use std::sync::atomic::Ordering;

use axum::http::StatusCode;
use ovxa_api::scheduler;
use serde_json::{Value, json};

use crate::support::{Tenant, TestApp};

async fn verdict(app: &TestApp, tenant: &Tenant, session: uuid::Uuid) -> Value {
    app.get(&tenant.owner, &format!("/sessions/{session}")).await["evaluation"].clone()
}

#[tokio::test]
async fn the_backend_decides_not_the_agent() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    // The agent reports success every time. Only the bookings differ.
    let run = app.launch(&tenant, json!({ "repetitions": 3 })).await;
    for (bookings, status, classification) in [
        (vec![80_850], "PASS", "COMPLETED"),
        (vec![], "FAIL", "INCORRECT_COMPLETION_CLAIM"),
        (vec![40_000, 40_000], "FAIL", "DUPLICATE_OPERATION"),
    ] {
        let assigned = app.claim().await.unwrap();
        app.execute(&assigned, &bookings).await;
        let evaluation = verdict(&app, &tenant, assigned.session).await;
        assert_eq!(
            (&evaluation["status"], &evaluation["classification"]),
            (&json!(status), &json!(classification))
        );
        assert!(
            app.backend.sealed.lock().unwrap().contains(&assigned.sandbox),
            "evidence is read from a sealed sandbox"
        );
    }
    let run = app.run(&tenant, run).await;
    assert_eq!((&run["state"], &run["sessions_passed"]), (&json!("COMPLETED"), &json!(1)));
}

#[tokio::test]
async fn missing_evidence_is_never_a_success() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({})).await;
    let assigned = app.claim().await.unwrap();
    app.backend.state_unavailable.store(true, Ordering::SeqCst);
    app.execute(&assigned, &[80_850]).await;
    assert_eq!(verdict(&app, &tenant, assigned.session).await["status"], "INCONCLUSIVE");
}

#[tokio::test]
async fn a_worker_is_not_told_how_it_is_judged() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({})).await;
    let assignment = app.claim().await.unwrap().body.to_string();
    for secret in ["assertions", "faults", "fixture", "control"] {
        assert!(!assignment.contains(secret), "the assignment mentions {secret}: {assignment}");
    }
}

#[tokio::test]
async fn launching_twice_with_one_key_starts_one_run() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let path = format!("/experiments/{}/run", app.experiment(&tenant, json!({})).await);
    let key = [("idempotency-key", "k1")];
    let launch = || app.call_with(&tenant.owner, "POST", &path, Some(json!({})), &key);
    let (first, second) = tokio::join!(launch(), launch());
    assert_eq!(first.1["id"], second.1["id"], "{first:?} {second:?}");
    let mut statuses = [first.0.as_u16(), second.0.as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 201]);
    assert_eq!(app.get(&tenant.owner, "/runs").await["items"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn parallel_claims_respect_the_concurrency_limit() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({ "repetitions": 5, "concurrency": 2 })).await;
    let (a, b, c, d) = tokio::join!(app.claim(), app.claim(), app.claim(), app.claim());
    let claimed: Vec<_> = [a, b, c, d].into_iter().flatten().collect();
    assert_eq!(claimed.len(), 2);
    assert_ne!(claimed[0].session, claimed[1].session);
    app.execute(&claimed[0], &[80_850]).await;
    assert!(app.claim().await.is_some(), "a finished session frees its slot");
    assert!(app.claim().await.is_none());
}

#[tokio::test]
async fn a_large_experiment_does_not_starve_another_organization() {
    let app = TestApp::start().await;
    let (large, small) = (app.tenant("large").await, app.tenant("small").await);
    app.launch(&large, json!({ "repetitions": 5 })).await;
    app.launch(&small, json!({})).await;
    app.claim().await.unwrap();
    let second = app.claim().await.unwrap();
    app.get(&small.owner, &format!("/sessions/{}", second.session)).await;
}

#[tokio::test]
async fn a_lost_worker_is_replaced_and_can_no_longer_write() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let run = app.launch(&tenant, json!({})).await;
    let lost = app.claim().await.unwrap();
    app.started(&lost).await;
    app.backend.book(lost.sandbox, 80_850);
    assert_eq!(scheduler::reap_expired_leases(&app.state).await.unwrap(), 0, "a live lease is left alone");

    app.sql("UPDATE execution_jobs SET lease_expires_at = now() - interval '1 second'").await.unwrap();
    assert_eq!(scheduler::reap_expired_leases(&app.state).await.unwrap(), 1);
    assert_eq!(app.report(&lost, "completed").await, StatusCode::CONFLICT, "the old lease is refused");

    assert!(app.claim().await.is_none(), "a retry waits for its backoff");
    app.sql("UPDATE execution_jobs SET available_at = now()").await.unwrap();
    let retry = app.claim().await.unwrap();
    assert_eq!(retry.attempt, 2);
    assert_ne!(retry.sandbox, lost.sandbox, "a retry never sees the first attempt's booking");
    app.execute(&retry, &[80_850]).await;

    assert_eq!(verdict(&app, &tenant, lost.session).await["status"], "INFRASTRUCTURE_ERROR");
    let run = app.run(&tenant, run).await;
    assert_eq!((&run["state"], &run["sessions_passed"]), (&json!("COMPLETED"), &json!(1)));
}

#[tokio::test]
async fn repeated_infrastructure_failures_end_the_job() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let run = app.launch(&tenant, json!({})).await;
    app.backend.failures_to_create.store(10, Ordering::SeqCst);
    for _ in 0..5 {
        assert!(app.claim().await.is_none());
        app.sql("UPDATE execution_jobs SET available_at = now()").await.unwrap();
    }
    assert_eq!(app.backend.failures_to_create.load(Ordering::SeqCst), 7, "three attempts, then no more");
    let run = app.run(&tenant, run).await;
    assert_eq!((&run["state"], &run["jobs_failed"]), (&json!("FAILED"), &json!(1)));
}

#[tokio::test]
async fn pause_lets_active_sessions_finish_and_resume_continues() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let run = app.launch(&tenant, json!({ "repetitions": 2 })).await;
    let command =
        async |name: &str| app.call(&tenant.owner, "POST", &format!("/runs/{run}/{name}"), None).await;

    let active = app.claim().await.unwrap();
    assert_eq!(command("pause").await.1["state"], "PAUSING");
    assert!(app.claim().await.is_none());
    app.execute(&active, &[80_850]).await;
    assert_eq!(app.run(&tenant, run).await["state"], "PAUSED");
    assert_eq!(command("resume").await.1["state"], "RUNNING");
    let next = app.claim().await.unwrap();
    app.execute(&next, &[80_850]).await;
    assert_eq!(app.run(&tenant, run).await["state"], "COMPLETED");
    assert_eq!(command("pause").await.0, StatusCode::CONFLICT, "a finished run cannot be paused");
}

#[tokio::test]
async fn cancel_stops_active_sessions() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let run = app.launch(&tenant, json!({ "repetitions": 3 })).await;
    let active = app.claim().await.unwrap();
    app.started(&active).await;
    let (status, body) = app.call(&tenant.owner, "POST", &format!("/runs/{run}/cancel"), None).await;
    assert_eq!((status, &body["state"]), (StatusCode::OK, &json!("CANCELLED")));
    let (status, body) =
        app.worker(&format!("/sessions/{}/heartbeat", active.session), Some(&active.lease), json!({})).await;
    assert_eq!((status, &body["code"]), (StatusCode::CONFLICT, &json!("LEASE_LOST")));
    assert!(app.claim().await.is_none());
    assert!(app.backend.sealed.lock().unwrap().contains(&active.sandbox));
}

#[tokio::test]
async fn a_budget_stops_new_sessions_unless_it_was_approved() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    // One session costs at least $0.00082 (one billed minute), so this fits two of five.
    let design = json!({ "repetitions": 5, "budget_micros": 2_000 });
    let experiment = app.experiment(&tenant, design).await;
    let path = format!("/experiments/{experiment}/run");

    let (status, body) = app.call(&tenant.owner, "POST", &path, Some(json!({}))).await;
    assert_eq!((status, &body["code"]), (StatusCode::CONFLICT, &json!("BUDGET_APPROVAL_REQUIRED")));
    let approval = Some(json!({ "approve_over_budget": true }));
    let researcher = app.member(&tenant, "researcher").await;
    assert_eq!(app.call(&researcher, "POST", &path, approval.clone()).await.0, StatusCode::FORBIDDEN);
    let (status, approved) = app.call(&tenant.owner, "POST", &path, approval).await;
    assert_eq!(status, StatusCode::CREATED);
    let approved = approved["id"].as_str().unwrap();
    app.call(&tenant.owner, "POST", &format!("/runs/{approved}/cancel"), None).await;

    // A limit set after the launch still holds for a run nobody approved.
    let run = app.launch(&tenant, json!({ "repetitions": 5 })).await;
    let limit = Some(json!({ "monthly_limit_micros": 2_000 }));
    assert!(app.call(&tenant.owner, "PUT", "/budgets", limit).await.0.is_success());
    let mut executed = 0;
    while let Some(assigned) = app.claim().await {
        app.execute(&assigned, &[80_850]).await;
        executed += 1;
    }
    assert_eq!(executed, 2);
    let run = app.run(&tenant, run).await;
    assert_eq!((&run["state"], &run["jobs_cancelled"]), (&json!("PARTIALLY_COMPLETED"), &json!(3)));
    assert!(run["cost_micros"].as_i64().unwrap() <= 2_000);
}

#[tokio::test]
async fn events_can_be_sent_twice_and_evaluation_can_be_repeated() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({})).await;
    let assigned = app.claim().await.unwrap();
    app.started(&assigned).await;
    let batch = json!({ "steps": 1, "current_step": "confirm_booking",
        "events": [{ "seq": 0, "t_ms": 5, "kind": "action", "name": "confirm_booking", "detail": {} }] });
    for _ in 0..2 {
        let path = format!("/sessions/{}/events", assigned.session);
        assert_eq!(app.worker(&path, Some(&assigned.lease), batch.clone()).await.0, StatusCode::NO_CONTENT);
    }
    app.backend.book(assigned.sandbox, 80_850);
    app.report(&assigned, "completed").await;

    let path = format!("/sessions/{}/reevaluate", assigned.session);
    let (status, replay) = app.call(&tenant.owner, "POST", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{replay}");
    assert_eq!(replay["events"].as_array().unwrap().len(), 1);
    assert_eq!(replay["evaluation"]["status"], "PASS");
    assert_eq!(replay["previous_evaluations"].as_array().unwrap().len(), 1, "the first verdict is kept");
}

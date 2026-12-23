use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::json;
use uuid::Uuid;

use crate::support::{Caller, TestApp, id};

/// Tables that hold no tenant data.
const GLOBAL_TABLES: &[&str] = &["_sqlx_migrations", "auth_sessions", "price_catalog", "workers"];

#[tokio::test]
async fn every_tenant_table_enforces_row_level_security() {
    let app = TestApp::start().await;
    let tables: Vec<(String, bool)> = sqlx::query_as(
        "SELECT relname::text, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'",
    )
    .fetch_all(app.state.db.system())
    .await
    .unwrap();
    assert!(tables.len() > 15);
    for (table, protected) in tables {
        assert!(protected || GLOBAL_TABLES.contains(&table.as_str()), "{table} has no row-level security");
    }
    let bypass: bool = sqlx::query_scalar(
        "SELECT bool_or(rolsuper OR rolbypassrls) FROM pg_roles WHERE rolname IN ('ovxa_app', 'ovxa_system')",
    )
    .fetch_one(app.state.db.system())
    .await
    .unwrap();
    assert!(!bypass, "a service role can bypass row-level security");
}

#[tokio::test]
async fn the_tenant_role_sees_only_its_organization() {
    let app = TestApp::start().await;
    let (a, b) = (app.tenant("a").await, app.tenant("b").await);

    let without: i64 = sqlx::query_scalar("SELECT count(*) FROM projects")
        .fetch_one(app.state.db.app_without_tenant())
        .await
        .unwrap();
    assert_eq!(without, 0, "no organization in scope must mean no rows");

    let mut tx = app.state.db.tenant(a.org).await.unwrap();
    let organizations: Vec<Uuid> =
        sqlx::query_scalar("SELECT DISTINCT org_id FROM projects").fetch_all(&mut *tx).await.unwrap();
    assert_eq!(organizations, [a.org]);
    // Naming the other organization explicitly does not help, and neither does writing.
    let changed = sqlx::query("UPDATE organizations SET monthly_budget_micros = 0 WHERE id = $1")
        .bind(b.org)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 0);
    let insert = sqlx::query("INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, 'x')")
        .bind(Uuid::now_v7())
        .bind(b.org)
        .execute(&mut *tx)
        .await;
    assert!(insert.is_err());
}

#[tokio::test]
async fn another_tenants_items_do_not_exist() {
    let app = TestApp::start().await;
    let (a, b) = (app.tenant("a").await, app.tenant("b").await);
    let run = app.launch(&a, json!({})).await;
    let assigned = app.claim().await.unwrap();
    app.execute(&assigned, &[80_850]).await;
    let experiment = id(&app.run(&a, run).await["experiment_id"]);
    let agent = id(&app.get(&a.owner, "/agents").await[0]["id"]);
    let scenario = id(&app.get(&a.owner, "/scenarios").await[0]["id"]);
    let own_version = id(&app.get(&b.owner, "/agents").await[0]["versions"][0]["id"]);
    let session = assigned.session;

    for (method, path) in [
        ("GET", format!("/experiments/{experiment}")),
        ("POST", format!("/experiments/{experiment}/run")),
        ("POST", format!("/experiments/{experiment}/clone")),
        ("POST", format!("/experiments/{experiment}/archive")),
        ("GET", format!("/runs/{run}")),
        ("GET", format!("/runs/{run}/results")),
        ("GET", format!("/runs/{run}/export")),
        ("POST", format!("/runs/{run}/cancel")),
        ("GET", format!("/sessions/{session}")),
        ("POST", format!("/sessions/{session}/reevaluate")),
        ("GET", format!("/agents/{agent}")),
        ("GET", format!("/scenarios/{scenario}")),
    ] {
        let body = (method == "POST").then(|| json!({ "name": "x" }));
        let (status, body) = app.call(&b.owner, method, &path, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {body}");
    }
    // A comparison answers as it would for a run that was never created.
    let compare = async |run: Uuid| {
        let path = format!(
            "/intelligence/comparisons?baseline_run_id={run}&candidate_agent_version_id={own_version}"
        );
        app.call(&b.owner, "GET", &path, None).await
    };
    assert_eq!(compare(run).await, compare(Uuid::now_v7()).await);
    for path in ["/experiments", "/runs", "/sessions"] {
        assert_eq!(app.get(&b.owner, path).await["items"], json!([]), "{path}");
        assert_eq!(app.get(&a.owner, path).await["items"].as_array().unwrap().len(), 1, "{path}");
    }
    assert_eq!(app.get(&b.owner, "/costs").await["sessions"], 0);

    // Another tenant's ids cannot be built into an own experiment either.
    let foreign = app.get(&a.owner, "/agents").await[0]["versions"][0]["id"].clone();
    let (status, _) = app.create_experiment(&b, json!({ "agent_version_ids": [foreign] })).await;
    assert!(status == StatusCode::NOT_FOUND || status == StatusCode::UNPROCESSABLE_ENTITY, "{status}");
}

#[tokio::test]
async fn the_organization_header_selects_but_never_grants() {
    let app = TestApp::start().await;
    let (a, b) = (app.tenant("a").await, app.tenant("b").await);
    let (status, _) = app.call(&a.owner.acting_in(b.org), "GET", "/projects", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = app.call(&a.owner.acting_in(a.org), "GET", "/projects", None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn roles_limit_what_a_member_can_do() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    let experiment = app.experiment(&tenant, json!({})).await;
    let viewer = app.member(&tenant, "viewer").await;
    assert_eq!(app.call(&viewer, "GET", "/runs", None).await.0, StatusCode::OK);
    for (method, path, body) in [
        ("POST", format!("/experiments/{experiment}/run"), json!({})),
        ("POST", "/projects".into(), json!({ "name": "x" })),
        ("PUT", "/budgets".into(), json!({ "monthly_limit_micros": 1 })),
        ("POST", "/api-keys".into(), json!({ "name": "x", "role": "viewer", "expires_in_days": 1 })),
        ("GET", "/audit-logs".into(), json!({})),
    ] {
        let (status, _) = app.call(&viewer, method, &path, Some(body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
}

#[tokio::test]
async fn api_keys_are_bound_to_one_organization_and_can_be_revoked() {
    let app = TestApp::start().await;
    let (a, b) = (app.tenant("a").await, app.tenant("b").await);
    let request = json!({ "name": "CI", "role": "service_account", "expires_in_days": 1 });
    let (status, created) = app.call(&a.owner, "POST", "/api-keys", Some(request)).await;
    assert_eq!(status, StatusCode::CREATED);
    let key = Caller::api_key(created["token"].as_str().unwrap());

    assert_eq!(app.call(&key, "GET", "/runs", None).await.0, StatusCode::OK);
    assert_eq!(app.call(&key.acting_in(b.org), "GET", "/runs", None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(app.call(&key, "GET", "/api-keys", None).await.0, StatusCode::FORBIDDEN);
    let listed = app.get(&a.owner, "/api-keys").await.to_string();
    assert!(!listed.contains(created["token"].as_str().unwrap()), "the key is shown only once");

    let path = format!("/api-keys/{}", created["id"].as_str().unwrap());
    assert_eq!(app.call(&b.owner, "DELETE", &path, None).await.0, StatusCode::NOT_FOUND);
    assert!(app.call(&a.owner, "DELETE", &path, None).await.0.is_success());
    assert_eq!(app.call(&key, "GET", "/runs", None).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn requests_without_valid_credentials_are_refused() {
    let app = TestApp::start().await;
    app.tenant("a").await;
    for path in ["/api/v1/projects", "/api/v1/auth/me", "/api/v1/stream/events"] {
        let response = app.send(Request::get(path).body(Body::empty()).unwrap()).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
    let claim = Request::post("/internal/worker/v1/claim")
        .header("authorization", "Bearer wrong")
        .header("content-type", "application/json")
        .body(Body::from("{}"))
        .unwrap();
    assert_eq!(app.send(claim).await.status(), StatusCode::UNAUTHORIZED);

    // Repeated guesses are slowed down.
    let mut last = StatusCode::OK;
    for _ in 0..12 {
        let login = Request::post("/api/v1/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "email": "owner@a.test", "password": "wrong" }).to_string()))
            .unwrap();
        last = app.send(login).await.status();
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn evidence_and_history_cannot_be_rewritten() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({})).await;
    let assigned = app.claim().await.unwrap();
    app.execute(&assigned, &[80_850]).await;
    for statement in [
        "UPDATE business_outcomes SET content_hash = 'x'",
        "DELETE FROM business_outcomes",
        "UPDATE evaluation_results SET status = 'PASS'",
        "DELETE FROM evaluation_results",
        "UPDATE scenario_versions SET name = 'x'",
        "UPDATE agent_versions SET config = '{}'",
        "UPDATE experiments SET repetitions = 99",
        "UPDATE audit_logs SET action = 'x'",
        "DELETE FROM audit_logs",
    ] {
        assert!(app.sql(statement).await.is_err(), "{statement}");
    }
}

#[tokio::test]
async fn artifacts_open_only_with_a_signed_link() {
    let app = TestApp::start().await;
    let tenant = app.tenant("a").await;
    app.launch(&tenant, json!({})).await;
    let assigned = app.claim().await.unwrap();
    app.started(&assigned).await;
    let upload = |name: &str| {
        Request::put(format!("/internal/worker/v1/sessions/{}/artifacts/{name}", assigned.session))
            .header("authorization", "Bearer integration-worker-token-0123456789")
            .header("x-lease-token", &assigned.lease)
            .body(Body::from("0123456789"))
            .unwrap()
    };
    assert_eq!(app.send(upload("page.html")).await.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(app.send(upload("video.webm")).await.status(), StatusCode::NO_CONTENT);

    let replay = app.get(&tenant.owner, &format!("/sessions/{}", assigned.session)).await;
    let link = replay["artifacts"][0]["url"].as_str().unwrap();
    let open = |link: String| Request::get(link).header("range", "bytes=2-4").body(Body::empty()).unwrap();
    let response = app.send(open(link.into())).await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["content-range"], "bytes 2-4/10");
    let longer = link.replacen("expires=", "expires=9", 1);
    assert_eq!(app.send(open(longer)).await.status(), StatusCode::FORBIDDEN);
}

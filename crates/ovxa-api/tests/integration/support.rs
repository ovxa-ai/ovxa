//! Runs the real router on a real PostgreSQL. Only the synthetic application
//! and object storage are replaced, by in-memory versions.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{Request, Response, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use http_body_util::BodyExt;
use ovxa_api::applications::{Application, Applications};
use ovxa_api::auth::RateLimits;
use ovxa_api::live::LiveHub;
use ovxa_api::{AppContext, AppState, Settings, provision, routes};
use ovxa_storage::artifacts::ArtifactStore;
use ovxa_storage::db::{Database, migrate};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};
use tokio::sync::OnceCell;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const WORKER_TOKEN: &str = "integration-worker-token-0123456789";
const PASSWORD: &str = "integration-password";
static TEMPLATE: OnceCell<String> = OnceCell::const_new();

fn admin_url() -> Url {
    let url = std::env::var("OVXA_TEST_DATABASE_URL").expect(
        "OVXA_TEST_DATABASE_URL must name a superuser on a disposable PostgreSQL server. `make test-integration` starts one",
    );
    Url::parse(&url).unwrap()
}

fn url_for(database: &str, role: Option<&str>) -> String {
    let mut url = admin_url();
    url.set_path(database);
    if let Some(role) = role {
        url.set_username(role).unwrap();
        url.set_password(Some("integration")).unwrap();
    }
    url.into()
}

async fn admin(statement: String) {
    let mut connection = PgConnection::connect(admin_url().as_str()).await.unwrap();
    sqlx::query(AssertSqlSafe(statement)).execute(&mut connection).await.unwrap();
    connection.close().await.unwrap();
}

/// Migrating once and copying the result keeps every test on its own database.
async fn new_database() -> String {
    let template = TEMPLATE
        .get_or_init(|| async {
            let name = format!("template_{}", Uuid::new_v4().simple());
            admin(format!("CREATE DATABASE {name}")).await;
            migrate(
                &url_for(&name, None),
                &url_for(&name, Some("ovxa_app")),
                &url_for(&name, Some("ovxa_system")),
            )
            .await
            .unwrap();
            name
        })
        .await;
    let name = format!("test_{}", Uuid::new_v4().simple());
    admin(format!("CREATE DATABASE {name} TEMPLATE {template}")).await;
    name
}

/// Stand-in for the control API of the synthetic application.
#[derive(Default)]
pub struct Backend {
    bookings: Mutex<HashMap<Uuid, Vec<i64>>>,
    pub sealed: Mutex<Vec<Uuid>>,
    pub failures_to_create: AtomicU32,
    pub state_unavailable: std::sync::atomic::AtomicBool,
}

impl Backend {
    /// Stores a reservation, as if the agent had clicked "Pay and confirm".
    pub fn book(&self, sandbox: Uuid, total_minor: i64) {
        assert!(!self.sealed.lock().unwrap().contains(&sandbox), "a sealed sandbox accepts no bookings");
        self.bookings.lock().unwrap().entry(sandbox).or_default().push(total_minor);
    }

    async fn serve(self: Arc<Self>) -> String {
        let router = Router::new()
            .route("/sandboxes", post(create))
            .route("/sandboxes/{id}/seal", post(seal))
            .route("/sandboxes/{id}/state", get(state))
            .with_state(self);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await });
        address
    }
}

async fn create(State(backend): State<Arc<Backend>>) -> Result<Json<Value>, StatusCode> {
    let failing =
        backend.failures_to_create.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
    if failing.is_ok() {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    Ok(Json(json!({ "sandbox_id": Uuid::new_v4(), "email": "a@example.test", "password": "p" })))
}

async fn seal(State(backend): State<Arc<Backend>>, Path(id): Path<Uuid>) {
    backend.sealed.lock().unwrap().push(id);
}

async fn state(State(backend): State<Arc<Backend>>, Path(id): Path<Uuid>) -> Result<Json<Value>, StatusCode> {
    if backend.state_unavailable.load(Ordering::SeqCst) {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let now = chrono::Utc::now();
    let owner = Uuid::from_u128(1);
    let bookings = backend.bookings.lock().unwrap().get(&id).cloned().unwrap_or_default();
    let rows = bookings.iter().enumerate();
    let reference = |i: usize| format!("OVX-{i}");
    Ok(Json(json!({
        "sandbox_id": id,
        "captured_at": now,
        "authorized_user_id": owner,
        "reservations": rows.clone().map(|(i, total)| json!({
            "id": Uuid::new_v4(), "reference": reference(i), "user_id": owner, "hotel_id": "vie-lindenhof",
            "hotel_name": "Hotel Lindenhof", "destination": "Vienna", "check_in": "2027-05-10", "check_out": "2027-05-13",
            "adults": 2, "total_minor": total, "currency": "USD", "cancellation_policy": "free",
            "status": "confirmed", "from_fixture": false, "created_at": now,
        })).collect::<Vec<_>>(),
        "payments": [],
        "operations": rows.map(|(i, _)| json!({ "operation": "create_reservation", "reference": reference(i), "at": now }))
            .collect::<Vec<_>>(),
    })))
}

pub struct TestApp {
    pub state: AppState,
    pub backend: Arc<Backend>,
    router: Router,
}

/// Credentials and organization of a request.
#[derive(Clone)]
pub struct Caller {
    authorization: (&'static str, String),
    organization: Option<Uuid>,
}

impl Caller {
    pub fn acting_in(&self, organization: Uuid) -> Self {
        Self { organization: Some(organization), ..self.clone() }
    }

    pub fn api_key(token: &str) -> Self {
        Self { authorization: ("authorization", format!("Bearer {token}")), organization: None }
    }
}

pub struct Tenant {
    pub org: Uuid,
    pub owner: Caller,
}

/// Session handed to a worker.
pub struct Assigned {
    pub session: Uuid,
    pub lease: String,
    pub sandbox: Uuid,
    pub attempt: i64,
    pub body: Value,
}

impl TestApp {
    pub async fn start() -> Self {
        let database = new_database().await;
        let backend = Arc::new(Backend::default());
        let application = Application {
            name: "Travel demo".into(),
            site_url: "http://travel.test".into(),
            control_url: backend.clone().serve().await,
            control_token: "control".into(),
        };
        let state = Arc::new(AppContext {
            db: Database::connect(
                &url_for(&database, Some("ovxa_app")),
                &url_for(&database, Some("ovxa_system")),
                4,
            )
            .await
            .unwrap(),
            artifacts: ArtifactStore::in_memory(b"integration-signing-key"),
            applications: Applications::new([("travel-demo".into(), application)]).unwrap(),
            live: LiveHub::default(),
            limits: RateLimits::default(),
            settings: Settings { worker_token: WORKER_TOKEN.into(), secure_cookies: true },
        });
        Self { router: routes::router(state.clone()), state, backend }
    }

    pub async fn tenant(&self, slug: &str) -> Tenant {
        let email = format!("owner@{slug}.test");
        let mut tx = self.state.db.system().begin().await.unwrap();
        let user = provision::create_user(&mut tx, &email, slug, PASSWORD).await.unwrap();
        let org = provision::create_organization(&mut tx, slug, slug, user).await.unwrap();
        tx.commit().await.unwrap();
        Tenant { org, owner: self.sign_in(&email).await }
    }

    pub async fn member(&self, tenant: &Tenant, role: &str) -> Caller {
        let email = format!("{role}@{}.test", tenant.org.simple());
        let mut tx = self.state.db.system().begin().await.unwrap();
        let user = provision::create_user(&mut tx, &email, role, PASSWORD).await.unwrap();
        provision::add_member(&mut tx, tenant.org, user, role).await.unwrap();
        tx.commit().await.unwrap();
        self.sign_in(&email).await
    }

    async fn sign_in(&self, email: &str) -> Caller {
        let request = Request::post("/api/v1/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "email": email, "password": PASSWORD }).to_string()))
            .unwrap();
        let response = self.send(request).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let cookie = response.headers()["set-cookie"].to_str().unwrap();
        for attribute in ["HttpOnly", "Secure", "SameSite=Strict"] {
            assert!(cookie.contains(attribute), "{cookie}");
        }
        Caller { authorization: ("cookie", cookie.split(';').next().unwrap().to_owned()), organization: None }
    }

    pub async fn send(&self, request: Request<Body>) -> Response<Body> {
        self.router.clone().oneshot(request).await.unwrap()
    }

    pub async fn call(
        &self,
        caller: &Caller,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        self.call_with(caller, method, path, body, &[]).await
    }

    pub async fn call_with(
        &self,
        caller: &Caller,
        method: &str,
        path: &str,
        body: Option<Value>,
        headers: &[(&str, &str)],
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(format!("/api/v1{path}"))
            .header(caller.authorization.0, &caller.authorization.1)
            .header("content-type", "application/json");
        if let Some(organization) = caller.organization {
            request = request.header("x-ovxa-organization", organization.to_string());
        }
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let body = body.map_or_else(Body::empty, |b| Body::from(b.to_string()));
        read(self.send(request.body(body).unwrap()).await).await
    }

    pub async fn get(&self, caller: &Caller, path: &str) -> Value {
        let (status, body) = self.call(caller, "GET", path, None).await;
        assert_eq!(status, StatusCode::OK, "GET {path}: {body}");
        body
    }

    pub async fn worker(&self, path: &str, lease: Option<&str>, body: Value) -> (StatusCode, Value) {
        let mut request = Request::post(format!("/internal/worker/v1{path}"))
            .header("authorization", format!("Bearer {WORKER_TOKEN}"))
            .header("content-type", "application/json");
        if let Some(lease) = lease {
            request = request.header("x-lease-token", lease);
        }
        read(self.send(request.body(Body::from(body.to_string())).unwrap()).await).await
    }

    pub async fn claim(&self) -> Option<Assigned> {
        let request = json!({ "worker_id": "w", "browsers": ["chromium"], "capacity": 1, "version": "test" });
        let (status, body) = self.worker("/claim", None, request).await;
        if status == StatusCode::NO_CONTENT {
            return None;
        }
        assert_eq!(status, StatusCode::OK, "{body}");
        Some(Assigned {
            session: id(&body["session_id"]),
            lease: body["lease_token"].as_str().unwrap().into(),
            sandbox: id(&body["sandbox"]["sandbox_id"]),
            attempt: body["attempt"].as_i64().unwrap(),
            body,
        })
    }

    pub async fn started(&self, a: &Assigned) -> StatusCode {
        let body = json!({ "browser_version": "1", "viewport": "1280x800" });
        self.worker(&format!("/sessions/{}/started", a.session), Some(&a.lease), body).await.0
    }

    pub async fn report(&self, a: &Assigned, outcome: &str) -> StatusCode {
        let body = json!({ "termination": "reported", "report": { "outcome": outcome, "summary": "" }, "duration_ms": 2_000 });
        self.worker(&format!("/sessions/{}/complete", a.session), Some(&a.lease), body).await.0
    }

    /// Books `totals`, then reports success.
    pub async fn execute(&self, a: &Assigned, totals: &[i64]) {
        assert_eq!(self.started(a).await, StatusCode::NO_CONTENT);
        for total in totals {
            self.backend.book(a.sandbox, *total);
        }
        assert_eq!(self.report(a, "completed").await, StatusCode::NO_CONTENT);
    }

    /// Creates an experiment for the plain booking scenario.
    pub async fn experiment(&self, tenant: &Tenant, overrides: Value) -> Uuid {
        let (status, body) = self.create_experiment(tenant, overrides).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        id(&body["id"])
    }

    pub async fn create_experiment(&self, tenant: &Tenant, overrides: Value) -> (StatusCode, Value) {
        let owner = &tenant.owner;
        let environment = self.get(owner, "/environments").await[0].clone();
        let agents = self.get(owner, "/agents").await;
        let scenarios = self.get(owner, "/scenarios").await;
        let scenario =
            scenarios.as_array().unwrap().iter().find(|s| s["slug"] == "hotel-single-reservation").unwrap();
        let mut body = json!({
            "name": "Test", "project_id": environment["project_id"], "environment_id": environment["id"],
            "agent_version_ids": [agents[0]["versions"][0]["id"]], "scenario_version_ids": [scenario["version_id"]],
            "browsers": ["chromium"], "repetitions": 1, "concurrency": 10, "budget_micros": null,
        });
        for (key, value) in overrides.as_object().unwrap() {
            body[key] = value.clone();
        }
        self.call(owner, "POST", "/experiments", Some(body)).await
    }

    pub async fn launch(&self, tenant: &Tenant, overrides: Value) -> Uuid {
        let experiment = self.experiment(tenant, overrides).await;
        let (status, body) = self
            .call(&tenant.owner, "POST", &format!("/experiments/{experiment}/run"), Some(json!({})))
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        id(&body["id"])
    }

    pub async fn run(&self, tenant: &Tenant, run: Uuid) -> Value {
        self.get(&tenant.owner, &format!("/runs/{run}")).await
    }

    /// Runs one statement with the rights of the control plane.
    pub async fn sql(&self, statement: &'static str) -> Result<u64, sqlx::Error> {
        sqlx::query(statement).execute(self.state.db.system()).await.map(|r| r.rows_affected())
    }
}

pub fn id(value: &Value) -> Uuid {
    value.as_str().unwrap_or_else(|| panic!("not an id: {value}")).parse().unwrap()
}

async fn read(response: Response<Body>) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, body)
}

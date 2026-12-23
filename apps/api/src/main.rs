use std::io::Write as _;
use std::sync::Arc;

use anyhow::Context as _;
use clap::{Args, Parser, Subcommand};
use ovxa_api::applications::{Application, Applications};
use ovxa_api::auth::RateLimits;
use ovxa_api::live::LiveHub;
use ovxa_api::{AppContext, Settings, provision, routes, scheduler};
use ovxa_storage::artifacts::{ArtifactStore, S3Config};
use ovxa_storage::db::{Database, migrate};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "ovxa", version, about = "OVXA control plane")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve the API and run the scheduler
    Serve(Box<Serve>),
    /// Apply database migrations
    Migrate(DatabaseUrls),
    /// Create the local demo organization and users if they do not exist
    SeedDemo(SeedDemo),
    /// Print the OpenAPI document
    Openapi,
    /// Ask a running server on this machine whether it is ready
    Healthcheck {
        #[arg(long, default_value = "http://127.0.0.1:4000/ready")]
        url: String,
    },
}

#[derive(Args)]
struct DatabaseUrls {
    /// Owner of the schema. Used for migrations only.
    #[arg(long, env = "OVXA_ADMIN_DATABASE_URL", hide_env_values = true)]
    admin_database_url: String,
    #[arg(long, env = "OVXA_APP_DATABASE_URL", hide_env_values = true)]
    app_database_url: String,
    #[arg(long, env = "OVXA_SYSTEM_DATABASE_URL", hide_env_values = true)]
    system_database_url: String,
}

#[derive(Args)]
struct SeedDemo {
    #[arg(long, env = "OVXA_APP_DATABASE_URL", hide_env_values = true)]
    app_database_url: String,
    #[arg(long, env = "OVXA_SYSTEM_DATABASE_URL", hide_env_values = true)]
    system_database_url: String,
    /// Password of the demo users
    #[arg(long, env = "OVXA_DEMO_PASSWORD", hide_env_values = true)]
    password: String,
}

#[derive(Args)]
struct Serve {
    #[arg(long, env = "OVXA_BIND", default_value = "127.0.0.1:4000")]
    bind: String,
    #[arg(long, env = "OVXA_APP_DATABASE_URL", hide_env_values = true)]
    app_database_url: String,
    #[arg(long, env = "OVXA_SYSTEM_DATABASE_URL", hide_env_values = true)]
    system_database_url: String,
    #[arg(long, env = "OVXA_DATABASE_CONNECTIONS", default_value_t = 10)]
    database_connections: u32,

    #[arg(long, env = "OVXA_S3_BUCKET")]
    s3_bucket: String,
    #[arg(long, env = "OVXA_S3_REGION", default_value = "us-east-1")]
    s3_region: String,
    /// Only for S3-compatible servers. Leave unset for AWS.
    #[arg(long, env = "OVXA_S3_ENDPOINT")]
    s3_endpoint: Option<String>,
    /// Leave unset to use the standard AWS credential chain.
    #[arg(long, env = "OVXA_S3_ACCESS_KEY_ID", hide_env_values = true)]
    s3_access_key_id: Option<String>,
    #[arg(long, env = "OVXA_S3_SECRET_ACCESS_KEY", hide_env_values = true)]
    s3_secret_access_key: Option<String>,

    /// Signs artifact links. At least 32 characters.
    #[arg(long, env = "OVXA_SIGNING_KEY", hide_env_values = true)]
    signing_key: String,
    /// Shared with browser workers. At least 32 characters.
    #[arg(long, env = "OVXA_WORKER_TOKEN", hide_env_values = true)]
    worker_token: String,
    /// Allow session cookies over plain HTTP. For local development only.
    #[arg(long, env = "OVXA_INSECURE_COOKIES", default_value_t = false, action = clap::ArgAction::Set)]
    insecure_cookies: bool,

    /// Address of the travel demo as the browser workers reach it
    #[arg(long, env = "OVXA_TRAVEL_SITE_URL")]
    travel_site_url: String,
    #[arg(long, env = "OVXA_TRAVEL_CONTROL_URL")]
    travel_control_url: String,
    #[arg(long, env = "TRAVEL_CONTROL_TOKEN", hide_env_values = true)]
    travel_control_token: String,

    /// Write logs as JSON
    #[arg(long, env = "OVXA_LOG_JSON", default_value_t = false, action = clap::ArgAction::Set)]
    log_json: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Serve(args) => serve(*args).await,
        Command::Migrate(urls) => {
            migrate(&urls.admin_database_url, &urls.app_database_url, &urls.system_database_url)
                .await
                .context("migration failed")?;
            println!("Database is up to date.");
            Ok(())
        }
        Command::SeedDemo(args) => seed_demo(args).await,
        Command::Openapi => {
            let mut out = std::io::stdout().lock();
            writeln!(out, "{}", routes::openapi().to_pretty_json()?)?;
            Ok(())
        }
        Command::Healthcheck { url } => {
            let client = reqwest::Client::builder().no_proxy().build()?;
            client.get(url).send().await?.error_for_status()?;
            Ok(())
        }
    }
}

async fn seed_demo(args: SeedDemo) -> anyhow::Result<()> {
    let db = Database::connect(&args.app_database_url, &args.system_database_url, 1).await?;
    let mut tx = db.system().begin().await?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE email = 'demo@ovxa.local')")
            .fetch_one(&mut *tx)
            .await?;
    if exists {
        println!("The demo organization already exists.");
        return Ok(());
    }
    let owner = provision::create_user(&mut tx, "demo@ovxa.local", "Demo Owner", &args.password).await?;
    let viewer = provision::create_user(&mut tx, "viewer@ovxa.local", "Demo Viewer", &args.password).await?;
    let org = provision::create_organization(&mut tx, "Local demo", "local-demo", owner).await?;
    provision::add_member(&mut tx, org, viewer, "viewer").await?;
    tx.commit().await?;
    println!(
        "Created demo@ovxa.local (owner) and viewer@ovxa.local (read only). The password is OVXA_DEMO_PASSWORD."
    );
    Ok(())
}

async fn serve(args: Serve) -> anyhow::Result<()> {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let logs = tracing_subscriber::fmt().with_env_filter(filter);
    if args.log_json {
        logs.json().init()
    } else {
        logs.init()
    }

    for (name, value) in [("OVXA_SIGNING_KEY", &args.signing_key), ("OVXA_WORKER_TOKEN", &args.worker_token)]
    {
        anyhow::ensure!(value.len() >= 32, "{name} must have at least 32 characters");
    }
    if args.insecure_cookies {
        tracing::warn!("session cookies are sent over plain HTTP; do not use this outside local development");
    }
    let db = Database::connect(&args.app_database_url, &args.system_database_url, args.database_connections)
        .await
        .context("could not connect to PostgreSQL; is it running, and did `ovxa migrate` finish?")?;
    let artifacts = ArtifactStore::s3(
        S3Config {
            bucket: args.s3_bucket,
            region: args.s3_region,
            endpoint: args.s3_endpoint,
            access_key_id: args.s3_access_key_id,
            secret_access_key: args.s3_secret_access_key,
        },
        args.signing_key.as_bytes(),
    )?;
    let travel = Application {
        name: "Travel demo".into(),
        site_url: args.travel_site_url,
        control_url: args.travel_control_url.trim_end_matches('/').into(),
        control_token: args.travel_control_token,
    };
    let state = Arc::new(AppContext {
        db,
        artifacts,
        applications: Applications::new([("travel-demo".into(), travel)])?,
        live: LiveHub::default(),
        limits: RateLimits::default(),
        settings: Settings { worker_token: args.worker_token, secure_cookies: !args.insecure_cookies },
    });

    let stop = CancellationToken::new();
    tokio::spawn(scheduler::maintain(state.clone(), stop.clone()));
    tokio::spawn({
        let (hub, pool, stop) = (state.live.clone(), state.db.system().clone(), stop.clone());
        async move {
            if let Err(error) = hub.listen(pool, stop).await {
                tracing::error!(%error, "live updates are off");
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(&args.bind)
        .await
        .with_context(|| format!("could not listen on {}; is the port in use?", args.bind))?;
    tracing::info!(address = %args.bind, "API is ready");
    let shutdown = {
        let stop = stop.clone();
        async move {
            shutdown_signal().await;
            tracing::info!("shutting down");
            stop.cancel();
        }
    };
    // Open event streams would hold a graceful shutdown forever, so it is bounded.
    tokio::select! {
        result = axum::serve(listener, routes::router(state)).with_graceful_shutdown(shutdown) => result?,
        () = async { stop.cancelled().await; tokio::time::sleep(std::time::Duration::from_secs(10)).await } => {}
    }
    Ok(())
}

async fn shutdown_signal() {
    let interrupt = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! { _ = interrupt => {}, _ = terminate.recv() => {} }
            return;
        }
    }
    let _ = interrupt.await;
}

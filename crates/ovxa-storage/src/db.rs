use std::time::Duration;

use sqlx::postgres::{PgConnection, PgPoolOptions};
use sqlx::{AssertSqlSafe, Connection, PgPool, Postgres, Transaction};
use url::Url;
use uuid::Uuid;

pub static MIGRATIONS: sqlx::migrate::Migrator = sqlx::migrate!("../../database/migrations");

#[derive(Debug, thiserror::Error)]
pub enum SetupError {
    #[error("invalid database URL: {0}")]
    Url(#[from] url::ParseError),
    #[error("the {0} database URL must name the {1} role and include a password")]
    Role(&'static str, &'static str),
    #[error(transparent)]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

/// The two connection pools. Request handlers acting for a user go through
/// [`Database::tenant`]; there is no way to use the tenant role without an
/// organization in scope.
#[derive(Clone)]
pub struct Database {
    app: PgPool,
    system: PgPool,
}

pub type Tx = Transaction<'static, Postgres>;

impl Database {
    pub async fn connect(app_url: &str, system_url: &str, max_connections: u32) -> Result<Self, sqlx::Error> {
        let options =
            || PgPoolOptions::new().max_connections(max_connections).acquire_timeout(Duration::from_secs(5));
        let (app, system) = (options().connect(app_url).await?, options().connect(system_url).await?);
        Ok(Self { app, system })
    }

    /// Starts a transaction restricted to one organization.
    ///
    /// The setting is transaction-local, so it disappears on commit or
    /// rollback and cannot leak to the next user of the pooled connection.
    pub async fn tenant(&self, org_id: Uuid) -> Result<Tx, sqlx::Error> {
        let mut tx = self.app.begin().await?;
        sqlx::query("SELECT set_config('ovxa.org_id', $1, true)")
            .bind(org_id.to_string())
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    /// Cross-tenant access for sign-in, scheduling and workers.
    pub fn system(&self) -> &PgPool {
        &self.system
    }

    /// The tenant pool without a tenant. Exposed to test that it sees nothing.
    #[doc(hidden)]
    pub fn app_without_tenant(&self) -> &PgPool {
        &self.app
    }
}

/// Applies migrations as the schema owner, then lets the two service roles log
/// in with the passwords from their connection URLs.
pub async fn migrate(admin_url: &str, app_url: &str, system_url: &str) -> Result<(), SetupError> {
    let mut connection = PgConnection::connect(admin_url).await?;
    MIGRATIONS.run(&mut connection).await?;
    for (name, role, url) in [("app", "ovxa_app", app_url), ("system", "ovxa_system", system_url)] {
        let url = Url::parse(url)?;
        let password = url.password().filter(|p| !p.is_empty() && url.username() == role);
        let password = password.ok_or(SetupError::Role(name, role))?;
        // These statements take no bind parameters, so PostgreSQL quotes the values.
        let statement: String = sqlx::query_scalar(
            "SELECT format('ALTER ROLE %1$I LOGIN PASSWORD %2$L; GRANT CONNECT ON DATABASE %3$I TO %1$I',
                           $1::text, $2::text, current_database())",
        )
        .bind(role)
        .bind(password)
        .fetch_one(&mut connection)
        .await?;
        sqlx::raw_sql(AssertSqlSafe(statement)).execute(&mut connection).await?;
    }
    connection.close().await?;
    Ok(())
}

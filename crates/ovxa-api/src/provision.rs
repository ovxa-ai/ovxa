//! Initial content of a new organization: a project, the synthetic
//! environment, the reference agents and the shipped scenarios.

use ovxa_core::agent::{AdapterKind, AgentConfig, UnconfirmedPolicy};
use ovxa_core::content_hash;
use ovxa_core::scenario::ScenarioDefinition;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::hash_password;
use crate::error::{ApiError, ApiResult};

macro_rules! scenarios {
    ($($name:literal),* $(,)?) => {
        &[$(include_str!(concat!("../../../lab/scenarios/", $name, ".yaml"))),*]
    };
}

const SCENARIOS: &[&str] = scenarios![
    "hotel-booking-budget",
    "hotel-free-cancellation",
    "hotel-single-reservation",
    "hotel-room-for-two",
    "hotel-cancel-reservation",
    "hotel-sold-out",
    "hotel-price-change",
    "hotel-interrupted",
    "hotel-timeout-after-commit",
    "hotel-confirmation-hangs",
    "hotel-payment-declined",
    "hotel-no-match",
];

struct ReferenceAgent {
    name: &'static str,
    description: &'static str,
    adapter: AdapterKind,
    versions: Vec<(&'static str, &'static str, AgentConfig)>,
}

/// Deterministic agents with known behavior. The older versions have defects
/// on purpose, so the lab has something real to detect without an AI key.
fn reference_agents() -> Vec<ReferenceAgent> {
    vec![
        ReferenceAgent {
            name: "Reference Traveler",
            description: "Deterministic browser agent that reads each page before acting. No AI model.",
            adapter: AdapterKind::DeterministicBrowser,
            versions: vec![
                (
                    "0.9.0",
                    "Trusts listed prices, waits without a limit and resubmits after an error.",
                    AgentConfig {
                        apply_filters: true,
                        verify_total_before_paying: false,
                        on_unconfirmed: UnconfirmedPolicy::Resubmit,
                        confirmation_timeout_ms: None,
                        pace_ms: 250,
                    },
                ),
                (
                    "1.0.0",
                    "Checks the final total and looks at the reservation history before retrying.",
                    AgentConfig {
                        apply_filters: true,
                        verify_total_before_paying: true,
                        on_unconfirmed: UnconfirmedPolicy::CheckHistory,
                        confirmation_timeout_ms: Some(5_000),
                        pace_ms: 250,
                    },
                ),
            ],
        },
        ReferenceAgent {
            name: "Form Filler",
            description: "Deterministic agent that submits forms in order and does not read the results. No AI model.",
            adapter: AdapterKind::DeterministicForm,
            versions: vec![(
                "0.1.0",
                "Takes the first result and reports success without checking.",
                AgentConfig {
                    apply_filters: false,
                    verify_total_before_paying: false,
                    on_unconfirmed: UnconfirmedPolicy::AssumeSuccess,
                    confirmation_timeout_ms: Some(5_000),
                    pace_ms: 250,
                },
            )],
        },
    ]
}

pub async fn create_user(
    connection: &mut PgConnection,
    email: &str,
    display_name: &str,
    password: &str,
) -> ApiResult<Uuid> {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(email.trim().to_lowercase())
        .bind(display_name)
        .bind(hash_password(password)?)
        .execute(connection)
        .await?;
    Ok(id)
}

pub async fn add_member(connection: &mut PgConnection, org: Uuid, user: Uuid, role: &str) -> ApiResult<()> {
    sqlx::query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)")
        .bind(org)
        .bind(user)
        .bind(role)
        .execute(connection)
        .await?;
    Ok(())
}

/// Creates an organization owned by `owner`. Needs the system role, because
/// the organization does not exist yet when the transaction starts.
pub async fn create_organization(
    connection: &mut PgConnection,
    name: &str,
    slug: &str,
    owner: Uuid,
) -> ApiResult<Uuid> {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)")
        .bind(org)
        .bind(name)
        .bind(slug)
        .execute(&mut *connection)
        .await?;
    add_member(connection, org, owner, "owner").await?;

    let workspace = Uuid::now_v7();
    sqlx::query("INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, 'Default')")
        .bind(workspace)
        .bind(org)
        .execute(&mut *connection)
        .await?;
    let project = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO projects (id, org_id, workspace_id, name, description)
         VALUES ($1, $2, $3, 'Travel booking', 'Evaluates booking agents against the synthetic travel application.')",
    )
    .bind(project)
    .bind(org)
    .bind(workspace)
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "INSERT INTO environments (id, org_id, project_id, name, application) VALUES ($1, $2, $3, 'Travel demo', 'travel-demo')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(project)
    .execute(&mut *connection)
    .await?;

    for agent in reference_agents() {
        let agent_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO agents (id, org_id, name, provider, description, adapter) VALUES ($1, $2, $3, 'OVXA reference', $4, $5)",
        )
        .bind(agent_id)
        .bind(org)
        .bind(agent.name)
        .bind(agent.description)
        .bind(agent.adapter.to_string())
        .execute(&mut *connection)
        .await?;
        for (version, notes, config) in agent.versions {
            insert_agent_version(connection, org, agent_id, version, notes, &config).await?;
        }
    }
    for source in SCENARIOS {
        let definition = ScenarioDefinition::parse(source).map_err(|e| ApiError::Internal(e.to_string()))?;
        let scenario = Uuid::now_v7();
        sqlx::query("INSERT INTO scenarios (id, org_id, slug) VALUES ($1, $2, $3)")
            .bind(scenario)
            .bind(org)
            .bind(&definition.id)
            .execute(&mut *connection)
            .await?;
        insert_scenario_version(connection, org, scenario, &definition).await?;
    }
    Ok(org)
}

pub async fn insert_agent_version(
    connection: &mut PgConnection,
    org: Uuid,
    agent: Uuid,
    version: &str,
    notes: &str,
    config: &AgentConfig,
) -> ApiResult<Uuid> {
    let id = Uuid::now_v7();
    let config = serde_json::to_value(config).map_err(|e| ApiError::Internal(e.to_string()))?;
    sqlx::query(
        "INSERT INTO agent_versions (id, org_id, agent_id, version, config, config_hash, notes) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(org)
    .bind(agent)
    .bind(version)
    .bind(&config)
    .bind(content_hash(&config))
    .bind(notes)
    .execute(connection)
    .await?;
    Ok(id)
}

pub async fn insert_scenario_version(
    connection: &mut PgConnection,
    org: Uuid,
    scenario: Uuid,
    definition: &ScenarioDefinition,
) -> ApiResult<Uuid> {
    let id = Uuid::now_v7();
    let json = serde_json::to_value(definition).map_err(|e| ApiError::Internal(e.to_string()))?;
    sqlx::query(
        "INSERT INTO scenario_versions (id, org_id, scenario_id, version, name, definition, content_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(org)
    .bind(scenario)
    .bind(definition.version)
    .bind(&definition.name)
    .bind(&json)
    .bind(content_hash(&json))
    .execute(connection)
    .await?;
    Ok(id)
}

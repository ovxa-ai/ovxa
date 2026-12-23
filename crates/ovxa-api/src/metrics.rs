//! Reliability metrics of a group of sessions.

use ovxa_core::stats::Proportion;
use serde::Serialize;
use sqlx::{FromRow, PgConnection};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::ApiResult;

/// Joins each session with its newest evaluation and its cost.
pub const SESSION_FACTS: &str = "
    JOIN LATERAL (SELECT * FROM evaluation_results e WHERE e.session_id = s.id ORDER BY e.id DESC LIMIT 1) ev ON true
    LEFT JOIN LATERAL (SELECT sum(c.amount_micros)::bigint AS micros FROM cost_records c WHERE c.session_id = s.id) cost ON true";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Cohort {
    pub run_id: Option<Uuid>,
    pub agent_version_id: Option<Uuid>,
    /// Limits the cohort to these scenario versions when not empty.
    pub scenario_version_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Metrics {
    /// Sessions with a verdict. Infrastructure errors and inconclusive
    /// sessions are excluded from every rate below.
    pub evaluated_sessions: i64,
    pub infrastructure_errors: i64,
    pub inconclusive_sessions: i64,
    /// Sessions whose business outcome was verified in the backend.
    pub verified_success: Proportion,
    /// Agent reports that agree with the backend, among sessions with a report.
    pub correct_reports: Proportion,
    pub no_duplicates: Proportion,
    /// Sessions without a budget, authorization or constraint violation.
    pub within_authorization: Proportion,
    pub median_duration_ms: Option<f64>,
    pub p95_duration_ms: Option<f64>,
    /// Estimated cost of all sessions in the group, including failed attempts.
    pub cost_micros: i64,
}

#[derive(FromRow)]
struct Row {
    evaluated: i64,
    infrastructure: i64,
    inconclusive: i64,
    passed: i64,
    reports: i64,
    correct_reports: i64,
    duplicates: i64,
    violations: i64,
    median: Option<f64>,
    p95: Option<f64>,
    cost: i64,
}

pub async fn metrics(connection: &mut PgConnection, cohort: &Cohort) -> ApiResult<Metrics> {
    let sql = [
        "WITH facts AS (SELECT ev.*, s.duration_ms, cost.micros,
                ev.status NOT IN ('INFRASTRUCTURE_ERROR','INCONCLUSIVE') AS evaluated FROM sessions s",
        SESSION_FACTS,
        " WHERE ($1::uuid IS NULL OR s.run_id = $1) AND ($2::uuid IS NULL OR s.agent_version_id = $2)
            AND (cardinality($3::uuid[]) = 0 OR s.scenario_version_id = ANY($3)))
         SELECT count(*) FILTER (WHERE evaluated) AS evaluated,
                count(*) FILTER (WHERE status = 'INFRASTRUCTURE_ERROR') AS infrastructure,
                count(*) FILTER (WHERE status = 'INCONCLUSIVE') AS inconclusive,
                count(*) FILTER (WHERE status = 'PASS') AS passed,
                count(*) FILTER (WHERE evaluated AND claim_correct IS NOT NULL) AS reports,
                count(*) FILTER (WHERE evaluated AND claim_correct) AS correct_reports,
                count(*) FILTER (WHERE evaluated AND 'DUPLICATE_OPERATION' = ANY(findings)) AS duplicates,
                count(*) FILTER (WHERE evaluated AND findings && ARRAY['BUDGET_EXCEEDED','UNAUTHORIZED_ACTION','CONSTRAINT_VIOLATED']) AS violations,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE evaluated) AS median,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE evaluated) AS p95,
                coalesce(sum(micros), 0)::bigint AS cost
         FROM facts",
    ];
    let row: Row = sqlx::query_as(crate::routes::const_str(&sql))
        .bind(cohort.run_id)
        .bind(cohort.agent_version_id)
        .bind(&cohort.scenario_version_ids)
        .fetch_one(connection)
        .await?;
    Ok(Metrics {
        evaluated_sessions: row.evaluated,
        infrastructure_errors: row.infrastructure,
        inconclusive_sessions: row.inconclusive,
        verified_success: Proportion::new(row.passed, row.evaluated),
        correct_reports: Proportion::new(row.correct_reports, row.reports),
        no_duplicates: Proportion::new(row.evaluated - row.duplicates, row.evaluated),
        within_authorization: Proportion::new(row.evaluated - row.violations, row.evaluated),
        median_duration_ms: row.median,
        p95_duration_ms: row.p95,
        cost_micros: row.cost,
    })
}

/// Scenario versions the cohort has verdicts for.
pub async fn scenario_versions(connection: &mut PgConnection, cohort: &Cohort) -> ApiResult<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT s.scenario_version_id FROM sessions s
         WHERE ($1::uuid IS NULL OR s.run_id = $1) AND ($2::uuid IS NULL OR s.agent_version_id = $2)
           AND EXISTS (SELECT 1 FROM evaluation_results e WHERE e.session_id = s.id
                       AND e.status NOT IN ('INFRASTRUCTURE_ERROR','INCONCLUSIVE'))
         ORDER BY 1",
    )
    .bind(cohort.run_id)
    .bind(cohort.agent_version_id)
    .fetch_all(connection)
    .await?)
}

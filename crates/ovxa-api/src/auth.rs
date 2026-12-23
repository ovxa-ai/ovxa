//! Authentication and authorization.

use std::num::NonZeroU32;
use std::sync::LazyLock;

use argon2::Argon2;
use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use axum::extract::FromRequestParts;
use axum::http::HeaderMap;
use axum::http::header::{AUTHORIZATION, COOKIE};
use axum::http::request::Parts;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use governor::{DefaultKeyedRateLimiter, Quota, RateLimiter};
use ovxa_core::role::{Permission, Role};
use rand::RngCore;
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::AppState;
use crate::error::{ApiError, ApiResult};

pub const SESSION_COOKIE: &str = "ovxa_session";
pub const SESSION_HOURS: i64 = 12;
const SESSION_PREFIX: &str = "ovxs_";
const API_KEY_PREFIX: &str = "ovxk_";
/// Selects one of the caller's organizations. It never grants access: the
/// membership is looked up on every request.
const ORGANIZATION_HEADER: &str = "x-ovxa-organization";

pub struct RateLimits {
    principals: DefaultKeyedRateLimiter<Uuid>,
    logins: DefaultKeyedRateLimiter<String>,
}

impl Default for RateLimits {
    fn default() -> Self {
        const fn n(value: u32) -> NonZeroU32 {
            match NonZeroU32::new(value) {
                Some(v) => v,
                None => NonZeroU32::MIN,
            }
        }
        Self {
            principals: RateLimiter::keyed(Quota::per_second(n(50)).allow_burst(n(200))),
            logins: RateLimiter::keyed(Quota::per_minute(n(10))),
        }
    }
}

impl RateLimits {
    pub fn check_login(&self, email: &str) -> ApiResult<()> {
        self.logins.check_key(&email.to_owned()).map_err(|_| ApiError::RateLimited)
    }

    /// Drops idle entries so the maps stay bounded.
    pub fn sweep(&self) {
        self.principals.retain_recent();
        self.logins.retain_recent();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActorKind {
    User,
    ApiKey,
}

/// Authenticated caller acting in one organization.
#[derive(Debug, Clone)]
pub struct Principal {
    pub kind: ActorKind,
    pub id: Uuid,
    /// Email or API key name, for display and audit.
    pub label: String,
    pub org_id: Uuid,
    pub role: Role,
    pub request_id: Option<String>,
}

impl Principal {
    pub fn require(&self, permission: Permission) -> ApiResult<()> {
        if self.role.allows(permission) {
            return Ok(());
        }
        Err(ApiError::Forbidden(format!("Your role ({}) does not allow this action.", self.role)))
    }

    /// Records an action in the same transaction as the change itself.
    pub async fn audit(
        &self,
        connection: &mut sqlx::PgConnection,
        action: &str,
        target: (&str, Uuid),
        metadata: Value,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO audit_logs (id, org_id, actor_type, actor_id, actor_label, action, target_type, target_id, metadata, request_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(match self.kind {
            ActorKind::User => "user",
            ActorKind::ApiKey => "api_key",
        })
        .bind(self.id)
        .bind(&self.label)
        .bind(action)
        .bind(target.0)
        .bind(target.1)
        .bind(metadata)
        .bind(&self.request_id)
        .execute(connection)
        .await
        .map(drop)
    }
}

/// A signed-in person, before an organization is chosen.
#[derive(Debug, Clone)]
pub struct SignedInUser {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
}

enum Credential {
    Session(String),
    ApiKey(String),
}

fn credential(headers: &HeaderMap) -> Option<Credential> {
    let classify = |token: &str| {
        if token.starts_with(SESSION_PREFIX) {
            Some(Credential::Session(token.into()))
        } else if token.starts_with(API_KEY_PREFIX) {
            Some(Credential::ApiKey(token.into()))
        } else {
            None
        }
    };
    if let Some(value) = headers.get(AUTHORIZATION) {
        return classify(value.to_str().ok()?.strip_prefix("Bearer ")?);
    }
    session_cookie(headers).and_then(|t| classify(&t))
}

pub fn session_cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| c.trim().strip_prefix(SESSION_COOKIE)?.strip_prefix('=').map(str::to_owned))
}

async fn user_for_session(state: &AppState, token: &str) -> ApiResult<SignedInUser> {
    let row: Option<(Uuid, String, String)> = sqlx::query_as(
        "SELECT u.id, u.email, u.display_name FROM auth_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()",
    )
    .bind(hash_token(token))
    .fetch_optional(state.db.system())
    .await?;
    let (id, email, display_name) = row.ok_or(ApiError::Unauthenticated)?;
    Ok(SignedInUser { id, email, display_name })
}

fn role(value: &str) -> ApiResult<Role> {
    value.parse().map_err(|_| ApiError::Internal(format!("unknown role {value}")))
}

impl FromRequestParts<AppState> for SignedInUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        match credential(&parts.headers) {
            Some(Credential::Session(token)) => {
                let user = user_for_session(state, &token).await?;
                state.limits.principals.check_key(&user.id).map_err(|_| ApiError::RateLimited)?;
                Ok(user)
            }
            _ => Err(ApiError::Unauthenticated),
        }
    }
}

impl FromRequestParts<AppState> for Principal {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let selected = match parts.headers.get(ORGANIZATION_HEADER) {
            Some(v) => Some(
                v.to_str()
                    .ok()
                    .and_then(|v| Uuid::parse_str(v).ok())
                    .ok_or_else(|| ApiError::invalid("x-ovxa-organization must be a UUID"))?,
            ),
            None => None,
        };
        let not_a_member = || ApiError::Forbidden("You are not a member of this organization.".into());
        let request_id = parts
            .headers
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(|v| v.chars().take(100).collect());

        let principal = match credential(&parts.headers).ok_or(ApiError::Unauthenticated)? {
            Credential::Session(token) => {
                let user = user_for_session(state, &token).await?;
                let row: Option<(Uuid, String)> = sqlx::query_as(
                    "SELECT org_id, role FROM memberships
                     WHERE user_id = $1 AND ($2::uuid IS NULL OR org_id = $2) ORDER BY created_at, org_id LIMIT 1",
                )
                .bind(user.id)
                .bind(selected)
                .fetch_optional(state.db.system())
                .await?;
                let (org_id, role_name) = row.ok_or_else(not_a_member)?;
                Principal {
                    kind: ActorKind::User,
                    id: user.id,
                    label: user.email,
                    org_id,
                    role: role(&role_name)?,
                    request_id,
                }
            }
            Credential::ApiKey(token) => {
                let row: Option<(Uuid, Uuid, String, String)> = sqlx::query_as(
                    "UPDATE api_keys SET last_used_at = now()
                     WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                     RETURNING id, org_id, name, role",
                )
                .bind(hash_token(&token))
                .fetch_optional(state.db.system())
                .await?;
                let (id, org_id, label, role_name) = row.ok_or(ApiError::Unauthenticated)?;
                if selected.is_some_and(|s| s != org_id) {
                    return Err(not_a_member());
                }
                Principal { kind: ActorKind::ApiKey, id, label, org_id, role: role(&role_name)?, request_id }
            }
        };
        state.limits.principals.check_key(&principal.id).map_err(|_| ApiError::RateLimited)?;
        Ok(principal)
    }
}

/// Proof that the request came from a worker holding the shared token.
pub struct Worker;

impl FromRequestParts<AppState> for Worker {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let given = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or_default();
        // Hashing first makes the comparison independent of length.
        if bool::from(hash_token(given).ct_eq(&hash_token(&state.settings.worker_token))) {
            Ok(Worker)
        } else {
            Err(ApiError::Unauthenticated)
        }
    }
}

pub fn hash_token(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

pub fn new_api_key() -> String {
    random_token(API_KEY_PREFIX)
}

pub fn hash_password(password: &str) -> ApiResult<String> {
    Argon2::default()
        .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
        .map(|h| h.to_string())
        .map_err(|e| ApiError::Internal(format!("password hashing failed: {e}")))
}

/// Verified when the email is unknown, so both cases take the same time.
static DECOY_HASH: LazyLock<Option<String>> = LazyLock::new(|| hash_password("decoy").ok());

/// Checks a password and opens a session. Returns the token once.
pub async fn sign_in(state: &AppState, email: &str, password: String) -> ApiResult<(String, DateTime<Utc>)> {
    let email = email.trim().to_lowercase();
    state.limits.check_login(&email)?;
    let row: Option<(Uuid, String)> = sqlx::query_as("SELECT id, password_hash FROM users WHERE email = $1")
        .bind(&email)
        .fetch_optional(state.db.system())
        .await?;
    let (user_id, stored) = match row {
        Some((id, hash)) => (Some(id), Some(hash)),
        None => (None, DECOY_HASH.clone()),
    };
    // Argon2 is CPU-bound on purpose; keep it off the async threads.
    let valid = tokio::task::spawn_blocking(move || {
        stored.is_some_and(|stored| {
            PasswordHash::new(&stored)
                .is_ok_and(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok())
        })
    })
    .await
    .map_err(|e| ApiError::Internal(e.to_string()))?;
    let (Some(user_id), true) = (user_id, valid) else {
        return Err(ApiError::Unauthenticated);
    };
    let token = random_token(SESSION_PREFIX);
    let expires_at = Utc::now() + chrono::Duration::hours(SESSION_HOURS);
    sqlx::query("INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)")
        .bind(hash_token(&token))
        .bind(user_id)
        .bind(expires_at)
        .execute(state.db.system())
        .await?;
    Ok((token, expires_at))
}

pub async fn sign_out(state: &AppState, token: &str) -> ApiResult<()> {
    sqlx::query("DELETE FROM auth_sessions WHERE token_hash = $1")
        .bind(hash_token(token))
        .execute(state.db.system())
        .await?;
    Ok(())
}

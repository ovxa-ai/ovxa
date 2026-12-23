use serde::{Deserialize, Serialize};
use strum::{Display, EnumString};
use utoipa::ToSchema;

/// Role held by a principal inside one organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Display, EnumString, ToSchema)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum Role {
    Owner,
    Administrator,
    Researcher,
    Developer,
    Analyst,
    Viewer,
    ServiceAccount,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Permission {
    /// Read any project data in the organization.
    Read,
    /// Create projects, environments, agents and scenarios.
    Configure,
    /// Create, launch, pause and cancel experiments; re-evaluate sessions.
    Execute,
    /// Launch a run whose estimate exceeds a configured budget.
    ApproveBudget,
    /// Manage API keys, budgets and read the audit log.
    Administer,
}

impl Role {
    pub fn allows(self, permission: Permission) -> bool {
        use Permission as P;
        match self {
            Role::Owner | Role::Administrator => true,
            Role::Researcher | Role::Developer => {
                matches!(permission, P::Read | P::Configure | P::Execute)
            }
            Role::ServiceAccount => matches!(permission, P::Read | P::Execute),
            Role::Analyst | Role::Viewer => matches!(permission, P::Read),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewers_cannot_mutate() {
        for p in [
            Permission::Configure,
            Permission::Execute,
            Permission::ApproveBudget,
            Permission::Administer,
        ] {
            assert!(!Role::Viewer.allows(p));
        }
        assert!(Role::Viewer.allows(Permission::Read));
    }

    #[test]
    fn only_admins_approve_budget_overruns() {
        assert!(Role::Owner.allows(Permission::ApproveBudget));
        assert!(!Role::Researcher.allows(Permission::ApproveBudget));
        assert!(!Role::ServiceAccount.allows(Permission::ApproveBudget));
    }
}

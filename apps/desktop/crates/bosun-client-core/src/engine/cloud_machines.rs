//! Machines that the server rents for this account. Who can have them, and everything about them, is for the server to say. This
//! end only signs the request with the key of this device.

use super::*;

const PATH: &str = "/v0/cloud-machines";

impl ClientEngine {
    pub(super) async fn cloud_machines(&self, operation: &str, agent: Option<&str>) -> Result<ActionOutcome, EngineError> {
        let (account_url, account, device, sign_seed) = {
            let d = self.inner.data.lock().unwrap_or_else(|e| e.into_inner());
            let AuthState::SignedIn { account_id, .. } = &d.state.auth_state else {
                return Err(EngineError::InvalidInput("not signed in".into()));
            };
            let identity = &d.identity;
            (d.state.settings.account_url.clone(), account_id.clone(), identity.device.clone(), Zeroizing::new(identity.sign_seed))
        };
        let mut body = json!({ "op": operation });
        if let Some(agent) = agent {
            body["agent"] = agent.into();
        }
        let (status, body) =
            AccountHttpClient::new(&account_url)?.post_signed(PATH, &account, &device, &sign_seed, &body).await?;
        Ok(ActionOutcome::CloudMachines { status, body })
    }
}

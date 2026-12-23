use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use hmac::{Hmac, Mac};
use object_store::aws::AmazonS3Builder;
use object_store::path::Path;
use object_store::{GetOptions, GetRange, ObjectStore, ObjectStoreExt, PutPayload};
use sha2::Sha256;
use uuid::Uuid;

pub struct S3Config {
    pub bucket: String,
    pub region: String,
    /// Set for S3-compatible servers; leave empty for AWS.
    pub endpoint: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
}

/// Private artifact storage. Objects are never public: readers get them from
/// the API through a signed, short-lived link.
#[derive(Clone)]
pub struct ArtifactStore {
    store: Arc<dyn ObjectStore>,
    signing_key: Arc<[u8]>,
}

pub struct Object {
    pub bytes: Bytes,
    /// Byte range actually returned, half open.
    pub range: std::ops::Range<u64>,
    pub total: u64,
}

impl ArtifactStore {
    pub fn s3(config: S3Config, signing_key: &[u8]) -> Result<Self, object_store::Error> {
        // Credentials come from the standard AWS chain unless set explicitly.
        let mut builder = AmazonS3Builder::from_env()
            .with_bucket_name(config.bucket)
            .with_region(config.region);
        if let Some(endpoint) = config.endpoint {
            builder = builder.with_allow_http(endpoint.starts_with("http://")).with_endpoint(endpoint);
        }
        if let (Some(id), Some(secret)) = (config.access_key_id, config.secret_access_key) {
            builder = builder.with_access_key_id(id).with_secret_access_key(secret);
        }
        Ok(Self::new(Arc::new(builder.build()?), signing_key))
    }

    pub fn in_memory(signing_key: &[u8]) -> Self {
        Self::new(Arc::new(object_store::memory::InMemory::new()), signing_key)
    }

    fn new(store: Arc<dyn ObjectStore>, signing_key: &[u8]) -> Self {
        Self { store, signing_key: signing_key.into() }
    }

    /// Storage path of an artifact. The organization comes first so bucket
    /// policies and lifecycle rules can be applied per tenant.
    pub fn key(org: Uuid, session: Uuid, name: &str) -> String {
        format!("org/{org}/session/{session}/{name}")
    }

    pub async fn put(&self, key: &str, body: Bytes) -> Result<(), object_store::Error> {
        self.store.put(&Path::from(key), PutPayload::from_bytes(body)).await.map(drop)
    }

    pub async fn get(&self, key: &str, range: Option<GetRange>) -> Result<Object, object_store::Error> {
        let options = GetOptions { range, ..Default::default() };
        let result = self.store.get_opts(&Path::from(key), options).await?;
        let (range, total) = (result.range.clone(), result.meta.size);
        Ok(Object { bytes: result.bytes().await?, range, total })
    }

    /// Writes and reads a small object to prove the bucket is usable.
    pub async fn check(&self) -> Result<(), object_store::Error> {
        self.put("health/check", Bytes::from_static(b"ok")).await?;
        self.get("health/check", None).await.map(drop)
    }

    /// Signs access to one artifact until `expires_at` (Unix seconds).
    pub fn sign(&self, artifact: Uuid, expires_at: i64) -> String {
        URL_SAFE_NO_PAD.encode(self.mac(artifact, expires_at).finalize().into_bytes())
    }

    pub fn verify(&self, artifact: Uuid, expires_at: i64, now: i64, signature: &str) -> bool {
        now < expires_at
            && URL_SAFE_NO_PAD
                .decode(signature)
                .is_ok_and(|s| self.mac(artifact, expires_at).verify_slice(&s).is_ok())
    }

    fn mac(&self, artifact: Uuid, expires_at: i64) -> Hmac<Sha256> {
        #[expect(clippy::expect_used, reason = "HMAC accepts keys of any length")]
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.signing_key).expect("any key length");
        mac.update(artifact.as_bytes());
        mac.update(&expires_at.to_be_bytes());
        mac
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signatures_bind_artifact_expiry_and_key() {
        let store = ArtifactStore::in_memory(b"key");
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let signature = store.sign(a, 100);
        assert!(store.verify(a, 100, 99, &signature));
        assert!(!store.verify(a, 100, 100, &signature), "expired");
        assert!(!store.verify(a, 101, 99, &signature), "extended expiry");
        assert!(!store.verify(b, 100, 99, &signature), "other artifact");
        assert!(!ArtifactStore::in_memory(b"other").verify(a, 100, 99, &signature), "other key");
        assert!(!store.verify(a, 100, 99, "not base64!"));
    }

    #[tokio::test]
    async fn ranges_are_served() {
        let store = ArtifactStore::in_memory(b"key");
        store.put("a/b", Bytes::from_static(b"0123456789")).await.unwrap();
        let object = store.get("a/b", Some(GetRange::Bounded(2..5))).await.unwrap();
        assert_eq!((&object.bytes[..], object.range, object.total), (&b"234"[..], 2..5, 10));
    }
}

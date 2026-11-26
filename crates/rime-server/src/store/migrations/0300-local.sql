CREATE INDEX job_nonce_purpose ON secret_nonces (purpose) WHERE purpose GLOB 'job-sign:*';

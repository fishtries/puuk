-- Only the last attempt needs expiry cleanup in HashSupervisor.tick.
-- Earlier leases can be renewed without rewriting this index.
CREATE INDEX IF NOT EXISTS idx_delivery_hash_lease
    ON delivery_versions(lease_until)
    WHERE state = 'hashing' AND attempts >= 2;

CREATE INDEX IF NOT EXISTS idx_delivery_hash_queue
    ON delivery_versions(changed_at)
    WHERE state IN ('pending','hashing');

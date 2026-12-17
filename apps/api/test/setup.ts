import { TEST_JWT_SECRET } from './helpers/jwt';

// Always override: tests must be deterministic and must never depend on (or
// leak) whatever JWT_SECRET a developer has in their shell or .env.
process.env.JWT_SECRET = TEST_JWT_SECRET;

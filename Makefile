.PHONY: load-seed load-burst load-test load-smoke

BASE_URL ?= http://localhost:3001
K6_VUS ?= 200
K6_DURATION ?= 60s

# Seed 1,000 active wallets, rules, vaults, and goals + mint tests/load/seeded-users.json
load-seed:
	cd backend && npm run seed:load

# Run concurrent payment-burst + limitGuard + claimPayment deduplication verification
load-burst:
	cd backend && npm run load:burst

# Execute the full 1,000-wallet / 200-VU k6 load test suite against $(BASE_URL)
load-test:
	BASE_URL=$(BASE_URL) K6_VUS=$(K6_VUS) K6_DURATION=$(K6_DURATION) k6 run tests/load/k6-1000-users.js

# Lightweight CI / local performance smoke verification (non-blocking)
load-smoke:
	node tests/load/ci-smoke.mjs

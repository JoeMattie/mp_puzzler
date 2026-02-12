.PHONY: dev stop db build test seed migrate

# Start DB + dev servers
dev: db
	pnpm dev

# Start just the database
db:
	docker compose up db -d
	@echo "Waiting for Postgres..."
	@until docker exec puzzler-db pg_isready -U postgres > /dev/null 2>&1; do sleep 0.5; done
	@echo "Postgres ready."

# Stop everything
stop:
	-pnpm exec turbo daemon stop 2>/dev/null
	docker compose down

# Build all packages
build:
	pnpm build

# Run tests
test:
	pnpm test

# Seed curated images
seed:
	pnpm -F @mp-puzzler/server db:seed

# Run database migrations
migrate:
	pnpm -F @mp-puzzler/server prisma migrate dev

name: Rukn Al-Gharb safe source QA
on:
  push:
    branches: [audit/secure-backend-and-games]
  pull_request:
    branches: [main]
jobs:
  syntax-and-model-check:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - name: Parse browser JavaScript and server TypeScript
        run: |
          node --check app.js
          npx --yes esbuild supabase/functions/app-api/index.ts --bundle --packages=external --format=esm --platform=neutral --outfile=/tmp/app-api.js
      - name: Validate SQL migration syntax
        run: |
          python -m pip install --disable-pip-version-check pglast
          python -c "from pglast import parse_sql; parse_sql(open('supabase/migrations/202611300001_manual_virtual_withdrawal_requests.sql', encoding='utf-8').read()); print('SQL migration parses successfully')"
      - name: Validate UI, API and simulate 10k / 100k / 1m rounds per game
        run: node scripts/qa-four-games.mjs

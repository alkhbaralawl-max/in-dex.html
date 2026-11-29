# Rukn Al-Gharb — QA and fairness test notes

## Reproducible simulation

From the `src` directory run:

```bash
npm install
npm run check
npm run simulate
```

The simulation defaults to 10,000 and 100,000 rounds per game, uses Node.js `crypto.randomInt`, and does not call production services or modify balances. You can override the target and sample sizes:

```bash
TARGET_RTP=95 ROUNDS=100000 npm run simulate
```

## Recorded 100,000-round sample

Target theoretical RTP: **95%** (5% theoretical house margin). Bet size: 1,000 virtual units.

| Game | Observed RTP | Observed margin | Standard error |
|---|---:|---:|---:|
| Wild West Gold | 95.123% | 4.877% | 0.257 pp |
| Apple Of Fortune | 95.496% | 4.504% | 0.294 pp |
| Red Rocket Crash | 94.932% | 5.068% | 0.229 pp |
| Crash | 94.624% | 5.376% | 0.229 pp |
| Spin and Win | 95.069% | 4.931% | 0.573 pp |
| Plinko | 95.119% | 4.881% | 0.269 pp |

These are Monte Carlo sample measurements, not a guarantee that any finite batch will equal 95%. The target RTP is the long-run mathematical expectation.

## Additional preview database checks

- Slot settlement procedure: passed.
- Wheel settlement procedure: passed.
- Plinko settlement procedure: passed after adding `plinko` to the settlement allowlist.
- Apple active-round start and settlement: passed.
- Rocket active-round start and settlement: passed.
- Virtual credit request with method, sender phone and optional receipt fields: insert and admin rejection path passed.
- Synthetic test account and associated test rows were removed after testing.

## Scope and limitations

- Per-account outcome scaling was removed from the application and admin controls. Game probabilities no longer depend on a player's identity, balance, or activity.
- Public and admin pages are restricted to the six agreed game IDs; the public matches section is removed.
- The legacy manual top-up request fields are restored. This preview still records virtual-credit requests for manual review; it is not a live payment gateway.
- The current preview build passed backend and inline-browser-script syntax checks. Public page, admin page and health endpoint returned HTTP 200; health reported database connectivity.
- Vercel SSO protects preview URLs. Automated interactive browser testing against the latest deployment was blocked by that protection, so login-to-game end-to-end testing on the latest build is not claimed as complete.
- No production deployment, production database migration, or production balance change was performed.

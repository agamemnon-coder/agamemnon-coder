# Setting up the profile README

GitHub shows `README.md` on your profile page when it sits in a public repository named exactly like your account.

1. **Create the repository.** On GitHub, signed in as `agamemnon-coder`: New repository, name `agamemnon-coder`,
   Public, and leave it empty (no README, no licence, no .gitignore: this folder has them).
2. **Push this folder.**
   ```sh
   git remote add origin https://github.com/agamemnon-coder/agamemnon-coder.git
   git push -u origin main
   ```
3. **Enable Actions.** In the repository: Settings → Actions → General → allow actions (at least `actions/checkout`,
   `actions/setup-node` and `step-security/harden-runner`). The workflow asks for `contents: write` itself, on its one
   job. Then Actions → refresh → Run workflow once, and check that it ends green.
4. **Done.** The profile page shows it; the workflow redraws it every day at 05:17 UTC.

Optional:

- **Lighthouse panel, refreshed daily:** add a free PageSpeed Insights API key as the repository secret
  `PAGESPEED_API_KEY` (Settings → Secrets and variables → Actions). Without it the panel keeps the scores measured on
  30 Nov 2026 (`data/lighthouse.json`, Lighthouse 13.6.0, mobile, median of 3) and says so on the panel.
- **Branch protection:** if you protect `main`, let `github-actions[bot]` push, or the daily commit is refused.

Run it by hand: `node scripts/build.mjs` (Node 22, no install). It exits 1 and keeps the last good SVG of any panel
whose source could not be read.

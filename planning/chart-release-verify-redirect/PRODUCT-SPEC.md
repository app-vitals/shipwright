# Chart Release verify step follows the Pages redirect

The Chart Release workflow's "Verify the live index lists the new version" step
fails even though the chart publishes: the Pages URL now answers 301 to the
custom domain, and `wait_for_live_index` uses `curl -fsS` without `-L`, so it never
sees the index. Chart Release runs 49213941028 and 49211108752 failed this way.

Requirements:
- `wait_for_live_index` follows redirects.
- `PAGES_URL` is unchanged (it feeds `helm repo index --url`).
- A regression test serves a 301 to the index and asserts the function returns 0.

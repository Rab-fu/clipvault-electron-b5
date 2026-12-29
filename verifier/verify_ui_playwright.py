#!/usr/bin/env python3
"""
Real headless Google Chrome verification for ClipVault Desktop:
1. Verifies static assets (index.html, styles.css, favicon.svg, app.js) return ZERO HTTP 404s
   across ALL 3 renderer directories: workspace/, solution/reference/, and meta_tests/alt_solution/.
2. Verifies REAL Chromium CSP enforcement by injecting an inline <script> and inline event handler
   and asserting both are BLOCKED with a `securitypolicyviolation` event.
3. Drives a REAL Node `vaultStore` backend (no hardcoded mock recovery data!) for BOTH:
   - Normal healthy startup -> reports/ui_preview_normal.png (no recovery banner)
   - Real corrupted vault.json (missing title) + valid backup + pending WAL ->
     reports/ui_preview_recovered.png (renders real recovery banner from backend!)
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import json
import subprocess
import sys
import tempfile
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
CHROME_PATH = "/usr/bin/google-chrome"
REPORTS = ROOT / "reports"
REPORTS.mkdir(parents=True, exist_ok=True)


def run_node_vault_scenario(scenario: str) -> dict:
    """Runs real solution/reference vaultStore in an isolated temp dir and returns actual state + recovery."""
    script = f"""
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {{ createVaultStore, VAULT_FILENAME, WAL_FILENAME }} from {(ROOT / 'solution/reference/src/main/vaultStore.js').as_uri()!r};

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cv-ui-real-'));
try {{
  const s1 = await createVaultStore({{ vaultDir: dir, writeDelayMs: 0 }});
  await s1.createClip({{ id: 'c1', title: 'PostgreSQL Diagnostics', content: 'SELECT * FROM pg_stat_activity;', tags: ['sql', 'ops'], pinned: true }});
  await s1.createClip({{ id: 'c2', title: 'Docker Offline Flag', content: 'docker run --rm --network none image pytest -q', tags: ['docker'], pinned: false }});

  if ({scenario!r} === 'recovered') {{
    // Corrupt primary vault.json with missing title AND append pending WAL entry
    const bad = {{ revision: 9, clips: [{{ id: 'bad', content: 'no title', tags: [], pinned: false, revision: 1, createdAt: 'x', updatedAt: 'x' }}] }};
    await fs.writeFile(path.join(dir, VAULT_FILENAME), JSON.stringify(bad), 'utf8');
    const walOp = {{
      op: 'create',
      revision: 3,
      ts: '2026-12-29T00:00:00.000Z',
      clip: {{ id: 'c3-wal', title: 'WAL Recovered Snippet', content: 'survived simulated crash before rename', tags: ['wal', 'recovery'], pinned: false, revision: 1, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' }}
    }};
    await fs.appendFile(path.join(dir, WAL_FILENAME), JSON.stringify(walOp) + '\\n', 'utf8');
  }}

  const s2 = await createVaultStore({{ vaultDir: dir, writeDelayMs: 0 }});
  const list = await s2.listClips('');
  const recovery = s2.getRecoveryInfo();
  console.log(JSON.stringify({{ recovery, ...list }}));
}} finally {{
  await fs.rm(dir, {{ recursive: true, force: true }});
}}
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    return json.loads(proc.stdout.strip())


def make_bridge_js(initial_data: dict) -> str:
    payload = json.dumps(initial_data)
    return f"""
(() => {{
  const seed = {payload};
  let rev = seed.revision;
  const clips = seed.clips;
  const recovery = seed.recovery;
  window.clipVault = Object.freeze({{
    listClips: async (q = '') => {{
      const s = String(q).trim().toLowerCase();
      const out = s ? clips.filter(c => c.title.toLowerCase().includes(s) || c.content.toLowerCase().includes(s)) : [...clips];
      return {{ ok: true, revision: rev, clips: out }};
    }},
    createClip: async (p) => {{
      rev += 1;
      const clip = {{ id: 'c-' + rev, title: p.title, content: p.content, tags: p.tags || [], pinned: false, revision: 1 }};
      clips.push(clip);
      return {{ ok: true, revision: rev, clip }};
    }},
    updateClip: async () => ({{ ok: true }}),
    deleteClip: async (id) => {{
      const idx = clips.findIndex(c => c.id === id);
      if (idx === -1) return {{ ok: false, error: {{ code: 'NOT_FOUND' }} }};
      clips.splice(idx, 1); rev += 1;
      return {{ ok: true, deletedId: id, revision: rev }};
    }},
    togglePin: async (id) => {{
      const c = clips.find(x => x.id === id);
      if (!c) return {{ ok: false, error: {{ code: 'NOT_FOUND' }} }};
      c.pinned = !c.pinned; c.revision += 1; rev += 1;
      return {{ ok: true, clip: c, revision: rev }};
    }},
    exportClips: async () => ({{ ok: true, count: clips.length }}),
    getRecoveryInfo: async () => ({{ ok: true, recovery }})
  }});
}})();
"""


def start_static(directory: Path):
    class QuietHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(directory), **kwargs)

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_address[1]
    Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{port}/index.html"


def verify_renderer_assets(browser, label: str, directory: Path, initial_data: dict, check_csp: bool):
    server, url = start_static(directory)
    http_404s = []
    console_errors = []
    page_errors = []
    try:
        page = browser.new_page(viewport={"width": 1120, "height": 720})
        page.on("response", lambda r: http_404s.append(f"{r.status} {r.url}") if r.status >= 400 else None)
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" and "Content Security Policy" not in m.text else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.add_init_script(make_bridge_js(initial_data))
        page.goto(url, wait_until="networkidle")
        page.wait_for_selector("#clip-list .clip-card")

        # Explicitly fetch favicon.svg to guarantee zero 404
        fav_status = page.evaluate("fetch('./favicon.svg').then(r => r.status)")
        assert fav_status == 200, f"[{label}] favicon.svg returned HTTP {fav_status}"
        css_status = page.evaluate("fetch('./styles.css').then(r => r.status)")
        assert css_status == 200, f"[{label}] styles.css returned HTTP {css_status}"

        if check_csp:
            csp_test = page.evaluate("""
              async () => {
                window.__CSP_INLINE_RAN__ = false;
                window.__CSP_ATTR_RAN__ = false;
                const violations = [];
                document.addEventListener('securitypolicyviolation', (e) => {
                  violations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
                });
                const s = document.createElement('script');
                s.textContent = 'window.__CSP_INLINE_RAN__ = true;';
                document.head.appendChild(s);
                const img = document.createElement('img');
                img.setAttribute('onerror', 'window.__CSP_ATTR_RAN__ = true;');
                img.setAttribute('src', 'data:image/svg+xml,<svg/>');
                document.body.appendChild(img);
                await new Promise(r => setTimeout(r, 100));
                s.remove();
                img.remove();
                return {
                  inlineRan: window.__CSP_INLINE_RAN__,
                  attrRan: window.__CSP_ATTR_RAN__,
                  violations
                };
              }
            """)
            assert csp_test["inlineRan"] is False, f"[{label}] CSP FAILED to block inline <script>!"
            assert csp_test["attrRan"] is False, f"[{label}] CSP FAILED to block inline onerror handler!"
            assert len(csp_test["violations"]) >= 1, f"[{label}] Expected real securitypolicyviolation event!"
            print(f"[PASS] [{label}] Real Chromium CSP blocked inline <script> & inline handler ({len(csp_test['violations'])} violations logged)")

        assert not http_404s, f"[{label}] HTTP >= 400 errors: {http_404s}"
        assert not console_errors, f"[{label}] Console errors: {console_errors}"
        assert not page_errors, f"[{label}] Page errors: {page_errors}"
        print(f"[PASS] [{label}] Zero 404s (CSS=200, favicon=200), 0 console errors, 0 page errors")
        return page
    finally:
        server.shutdown()
        server.server_close()


def main():
    normal_data = run_node_vault_scenario("normal")
    recovered_data = run_node_vault_scenario("recovered")
    assert normal_data["recovery"]["recovered"] is False
    assert recovered_data["recovery"]["recovered"] is True
    assert recovered_data["recovery"]["source"] == "backup+wal"
    assert len(recovered_data["clips"]) == 3

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROME_PATH,
            headless=True,
            args=["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
        )

        # 1. workspace/ asset check (no CSP expected on baseline)
        p_ws = verify_renderer_assets(browser, "workspace", ROOT / "workspace/src/renderer", normal_data, check_csp=False)
        p_ws.close()

        # 2. alt_solution/ asset + real CSP check
        p_alt = verify_renderer_assets(browser, "alt_solution", ROOT / "meta_tests/alt_solution/src/renderer", normal_data, check_csp=True)
        p_alt.close()

        # 3. solution/reference/ normal state -> screenshot
        p_norm = verify_renderer_assets(browser, "reference_normal", ROOT / "solution/reference/src/renderer", normal_data, check_csp=True)
        assert "hidden" in (p_norm.locator("#recovery-banner").get_attribute("class") or "")
        p_norm.screenshot(path=str(REPORTS / "ui_preview_normal.png"))
        p_norm.close()

        # 4. solution/reference/ REAL recovered state -> screenshot
        p_rec = verify_renderer_assets(browser, "reference_recovered", ROOT / "solution/reference/src/renderer", recovered_data, check_csp=True)
        banner = p_rec.locator("#recovery-banner").inner_text()
        assert "Recovered 3 clip(s) from backup+wal" in banner, f"Missing recovery banner: {banner}"
        assert p_rec.locator("#clip-list .clip-card").count() == 3
        p_rec.screenshot(path=str(REPORTS / "ui_preview_recovered.png"))
        print(f"[PASS] Real vaultStore backup+wal recovery banner rendered: {banner}")
        p_rec.close()

        browser.close()

    print("[OK] Chromium UI, asset completeness (3/3 dirs), real CSP enforcement, and real recovery banner verified.")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Real headless Google Chrome UI & CSP verification for ClipVault Desktop renderer.
Serves renderer/ over loopback HTTP, injects a contract-accurate mock `window.clipVault`
preload bridge, checks strict CSP enforcement, recovery banner display, create/search/pin/delete,
zero console/page errors, and captures reports/ui_preview_fixed.png.
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import sys
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
RENDERER_DIR = ROOT / "solution" / "reference" / "src" / "renderer"
SCREENSHOT_PATH = ROOT / "reports" / "ui_preview_fixed.png"
CHROME_PATH = "/usr/bin/google-chrome"


def start_static(directory: Path):
    class QuietHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(directory), **kwargs)

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_address[1]
    t = Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server, f"http://127.0.0.1:{port}/index.html"


BRIDGE_INIT_JS = """
(() => {
  let rev = 3;
  const clips = [
    { id: 'c1', title: 'PostgreSQL Diagnostics', content: 'SELECT * FROM pg_stat_activity;', tags: ['sql', 'ops'], pinned: true, revision: 1 },
    { id: 'c2', title: 'Docker Offline Flag', content: 'docker run --rm --network none image pytest -q', tags: ['docker'], pinned: false, revision: 1 }
  ];
  window.clipVault = Object.freeze({
    listClips: async (q = '') => {
      const s = String(q).trim().toLowerCase();
      const out = s ? clips.filter(c => c.title.toLowerCase().includes(s) || c.content.toLowerCase().includes(s)) : [...clips];
      return { ok: true, revision: rev, clips: out };
    },
    createClip: async (p) => {
      rev += 1;
      const clip = { id: 'c-' + rev, title: p.title, content: p.content, tags: p.tags || [], pinned: false, revision: 1 };
      clips.push(clip);
      return { ok: true, revision: rev, clip };
    },
    updateClip: async () => ({ ok: true }),
    deleteClip: async (id) => {
      const idx = clips.findIndex(c => c.id === id);
      if (idx === -1) return { ok: false, error: { code: 'NOT_FOUND' } };
      clips.splice(idx, 1);
      rev += 1;
      return { ok: true, deletedId: id, revision: rev };
    },
    togglePin: async (id) => {
      const c = clips.find(x => x.id === id);
      if (!c) return { ok: false, error: { code: 'NOT_FOUND' } };
      c.pinned = !c.pinned;
      c.revision += 1;
      rev += 1;
      return { ok: true, clip: c, revision: rev };
    },
    exportClips: async () => ({ ok: true, count: clips.length }),
    getRecoveryInfo: async () => ({
      ok: true,
      recovery: { recovered: true, source: 'backup+wal', quarantinedFile: 'vault.json.corrupt.1766970000', restoredCount: 2 }
    })
  });
})();
"""


def main():
    SCREENSHOT_PATH.parent.mkdir(parents=True, exist_ok=True)
    server, url = start_static(RENDERER_DIR)
    console_errors = []
    page_errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME_PATH,
                headless=True,
                args=["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
            )
            page = browser.new_page(viewport={"width": 1120, "height": 720})
            page.on("response", lambda r: console_errors.append(f"HTTP {r.status} {r.url}") if r.status >= 400 else None)
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script(BRIDGE_INIT_JS)

            page.goto(url, wait_until="networkidle")
            page.wait_for_selector("#clip-list .clip-card")

            # Verify crash recovery banner rendered
            banner_text = page.locator("#recovery-banner").inner_text()
            assert "Recovered 2 clip(s)" in banner_text and "backup+wal" in banner_text, f"Missing banner: {banner_text}"
            print(f"[PASS] Recovery banner rendered: {banner_text}")

            # Verify create interaction
            page.fill("#clip-title", "Electron IPC Checklist")
            page.fill("#clip-content", "contextIsolation: true, sandbox: true, nodeIntegration: false")
            page.fill("#clip-tags", "electron,security")
            page.click("#btn-create")
            page.wait_for_timeout(150)
            assert page.locator("#clip-list .clip-card").count() == 3
            print("[PASS] Create clip updated UI list (2 -> 3)")

            # Capture screenshot showing recovery banner + 3 clips
            page.screenshot(path=str(SCREENSHOT_PATH))

            # Verify search filter
            page.fill("#search-input", "Electron")
            page.wait_for_timeout(120)
            assert page.locator("#clip-list .clip-card").count() == 1
            page.fill("#search-input", "")
            page.wait_for_timeout(120)

            # Verify pin & delete
            page.locator('[data-clip-id="c-4"] button', has_text="Pin").click()
            page.wait_for_timeout(120)
            assert "pinned" in (page.locator('[data-clip-id="c-4"]').get_attribute("class") or "")
            page.locator('[data-clip-id="c2"] button', has_text="Delete").click()
            page.wait_for_timeout(120)
            assert page.locator("#clip-list .clip-card").count() == 2
            print("[PASS] Search, Pin, and Delete interactions verified")

            # Verify strict CSP meta tag present
            csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content") or ""
            assert "default-src 'self'" in csp and "script-src 'self'" in csp and "unsafe-inline" not in csp
            print(f"[PASS] Strict CSP meta verified: {csp}")

            browser.close()

        if console_errors or page_errors:
            print("[FAIL] Browser errors:", console_errors, page_errors, file=sys.stderr)
            sys.exit(1)
        print(f"[OK] Headless Chrome UI test passed (0 console errors, 0 page errors). Screenshot: {SCREENSHOT_PATH.name}")
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()

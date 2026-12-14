const { chromium } = require("playwright"),
  assert = require("node:assert/strict"),
  path = require("path");
(async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const item = (id) => ({
      id,
      title: id,
      createdAt: "2026-12-10T12:00:00Z",
      updatedAt: "2026-12-10T12:00:00Z",
      completed: false,
    });
    let snapshot = {
        version: 1,
        dailyItems: [item("Начало")],
        mainPurchases: [
          { ...item("Фото"), price: 1, imageUrl: "A".repeat(2100000) },
        ],
      },
      sha = "a".repeat(40),
      puts = 0,
      broken = false,
      privateRepo = true;
    async function device(width) {
      const p = await browser.newPage({
        viewport: { width, height: 820 },
        isMobile: width < 500,
        serviceWorkers: "block",
      });
      p.setDefaultTimeout(7500);
      p.on("dialog", (d) => d.accept());
      p.on("pageerror", (e) => console.error(e.message));
      await p.route("**/*", async (r) => {
        const url = new URL(r.request().url());
        if (url.host === "localhost")
          return r.fulfill({
            path: path.resolve("dist", url.pathname.slice(1) || "index.html"),
          });
        if (url.host !== "api.github.com") return r.abort();
        assert(url.pathname.startsWith("/repos/Levzik/pokupochki-data"));
        const reply = (json, status = 200) =>
          r.fulfill({
            json,
            status,
            headers: { "access-control-allow-origin": "*" },
          });
        if (url.pathname.endsWith("-data"))
          return reply({
            private: privateRepo,
            full_name: "Levzik/pokupochki-data",
          });
        if (url.pathname.includes("/git/blobs/"))
          return reply(broken ? {} : snapshot);
        if (r.request().method() === "GET")
          return reply({ type: "file", sha, content: "", encoding: "none" });
        const b = r.request().postDataJSON();
        assert.equal(b.sha, sha);
        if (++puts === 1) {
          snapshot.dailyItems.push(item("Конфликт"));
          sha = "b".repeat(40);
          return reply({}, 409);
        }
        snapshot = JSON.parse(Buffer.from(b.content, "base64").toString());
        sha = "c".repeat(40);
        return reply({});
      });
      await p.goto(
        "https://localhost/#sync=" +
          Buffer.from(
            JSON.stringify({
              githubRepo: "Levzik/pokupochki",
              githubToken: "synthetic",
            }),
          ).toString("base64"),
      );
      await p.getByText("Начало", { exact: true }).first().waitFor();
      return p;
    }
    const add = async (p, t) => {
      const input = p.getByPlaceholder("Что купить?").first();
      await input.fill(t);
      await input.press("Enter");
      await p.waitForTimeout(1700);
    };
    const sync = (p) =>
      p.locator('[title^="Синхронизировано"]:visible').first().click();
    const pc = await device(1366),
      mobile = await device(390);
    assert.equal(puts, 0);
    await add(pc, "ТестПК");
    assert.equal(puts, 2);
    await sync(mobile);
    await mobile.getByText("ТестПК", { exact: true }).first().waitFor();
    await mobile.getByText("Конфликт", { exact: true }).first().waitFor();
    await add(mobile, "Телефон");
    await sync(pc);
    await pc.getByText("Телефон", { exact: true }).first().waitFor();
    assert.equal(puts, 3);
    assert.equal(snapshot.mainPurchases[0].imageUrl.length, 2100000);
    broken = true;
    await add(pc, "Локально");
    assert.equal(puts, 3);
    privateRepo = false;
    broken = false;
    await add(mobile, "Секрет");
    assert.equal(puts, 3);
    console.log(
      "PASS desktop <-> mobile, 2.1 MB, 409 re-merge, idle, malformed and public blocked",
    );
  } finally {
    await browser.close();
  }
})();

// Newsletter admin, for moderators only. Shows subscriber counts and the list, the
// history of mailings, and sends a published recipe to every confirmed subscriber.
// "Send a test to" mails one address only, records nothing, and its unsubscribe
// link does nothing: use it to preview, and while SES is in the sandbox (where
// only verified addresses can receive mail). Talks to /admin/newsletter (moderator
// JWT via cohnsAuth; the API enforces it too).

(function () {
  "use strict";

  function apiBase() {
    var h = location.hostname;
    if (h === "localhost" || h.endsWith(".local")) return "http://localhost:8000";
    if (h === "cohns.net" || h.startsWith("www.") || h.startsWith("steve.")) return "https://api.cohns.net";
    return "https://api." + h;
  }

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === "disabled" || k === "checked") { n[k] = attrs[k]; }
      else { n.setAttribute(k, attrs[k]); }
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return n;
  }

  function msg(root, text) {
    root.innerHTML = "";
    root.appendChild(el("p", { class: "placeholder" }, [text]));
  }

  async function authJSON(url, opts) {
    var r = await window.cohnsAuth.authFetch(url, Object.assign({ mode: "cors" }, opts || {}));
    if (!r.ok) {
      var detail = "";
      try { detail = (await r.json()).detail || ""; } catch (e) { /* no body */ }
      throw new Error(typeof detail === "string" && detail ? detail : ("HTTP " + r.status));
    }
    return r.json();
  }

  function day(iso) {
    return iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
  }

  function table(headers, rows) {
    var t = el("table", { class: "admin-table" });
    t.appendChild(el("thead", {}, [el("tr", {}, headers.map(function (h) { return el("th", {}, [h]); }))]));
    var tb = el("tbody");
    rows.forEach(function (r) { tb.appendChild(el("tr", {}, r.map(function (c) { return el("td", {}, [String(c)]); }))); });
    t.appendChild(tb);
    return t;
  }

  function sendForm(recipes, data, reload) {
    var select = el("select", { class: "form-input" }, recipes.map(function (r) {
      return el("option", { value: r.slug }, [r.title]);
    }));
    var testTo = el("input", { class: "form-input", type: "email", placeholder: "Send a test to (optional)" });
    var force = el("input", { type: "checkbox" });
    var button = el("button", { type: "button", class: "btn", disabled: !data.email_enabled }, ["Send"]);
    var status = el("span", { class: "form-status" });

    button.addEventListener("click", async function () {
      var slug = select.value;
      var title = select.options[select.selectedIndex].text;
      var test = testTo.value.trim();
      if (!test && !window.confirm('Email "' + title + '" to ' + data.counts.confirmed + " confirmed subscriber(s)?")) return;
      button.disabled = true;
      status.textContent = "Sending…";
      try {
        var body = { recipe_slug: slug, force: force.checked };
        if (test) body.test_to = test;
        var r = await authJSON(apiBase() + "/admin/newsletter/send", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        status.textContent = (r.test ? "Test " : "") + "sent: " + r.sent + (r.failed ? ", failed: " + r.failed : "") + ".";
        if (!r.test) reload();
      } catch (e) {
        status.textContent = e.message;
      } finally {
        button.disabled = !data.email_enabled;
      }
    });

    return el("div", { class: "recipe-admin-bar" }, [
      el("div", { class: "import-row" }, [select, testTo]),
      el("div", { class: "import-row" }, [
        el("label", {}, [force, " Send again (this recipe was already mailed)"]), button, status,
      ]),
    ]);
  }

  async function load() {
    var root = document.getElementById("newsletter-admin");
    if (!window.cohnsAuth || !window.cohnsAuth.isSignedIn()) { msg(root, "Sign in to manage the newsletter."); return; }
    var user = window.cohnsAuth.getUser();
    if (!user || !user.isModerator) { msg(root, "You don't have access to this page."); return; }

    try {
      var data = await authJSON(apiBase() + "/admin/newsletter");
      var recipes = await (await fetch(apiBase() + "/recipes", { mode: "cors" })).json();
    } catch (e) {
      msg(root, "Couldn't load the newsletter (" + e.message + ").");
      return;
    }
    recipes.sort(function (a, b) { return (b.created_at || "").localeCompare(a.created_at || ""); });

    root.innerHTML = "";
    var c = data.counts;
    root.appendChild(el("p", {}, [
      c.confirmed + " confirmed · " + c.pending + " waiting to confirm · " + c.unsubscribed + " unsubscribed",
    ]));
    if (!data.email_enabled) {
      root.appendChild(el("p", { class: "recipe-slot-note" }, ["Email isn't configured in this environment, so sending is off."]));
    }

    root.appendChild(el("h2", {}, ["Send a recipe"]));
    root.appendChild(sendForm(recipes, data, load));

    root.appendChild(el("h2", {}, ["Mailings"]));
    root.appendChild(data.sends.length
      ? table(["Sent", "Recipe", "Delivered", "Failed"], data.sends.map(function (s) {
          return [day(s.sent_at), s.recipe_slug, s.sent_count, s.failed_count];
        }))
      : el("p", { class: "placeholder" }, ["Nothing sent yet."]));

    root.appendChild(el("h2", {}, ["Subscribers"]));
    root.appendChild(data.subscribers.length
      ? table(["Email", "Status", "Signed up", "Confirmed", "Unsubscribed"], data.subscribers.map(function (s) {
          return [s.email, s.status, day(s.created_at), day(s.confirmed_at), day(s.unsubscribed_at)];
        }))
      : el("p", { class: "placeholder" }, ["No subscribers yet."]));
  }

  document.addEventListener("DOMContentLoaded", function () { setTimeout(load, 0); });
})();

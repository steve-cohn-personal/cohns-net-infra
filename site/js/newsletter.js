// Recipe newsletter, public side. Three jobs, picked by what's on the page:
//   - recipe pages: the "Get new recipes by email" form (.recipe-signup-form) posts
//     the address to its action URL (the API's /newsletter/subscribe) as JSON;
//   - /newsletter/confirm/?t=…    : POSTs the token to confirm a signup;
//   - /newsletter/unsubscribe/?t=…: POSTs the token to unsubscribe.
// Confirm and unsubscribe are POSTs, not links straight to the API, so mail
// scanners that pre-fetch every link in a message can't act on someone's behalf.

(function () {
  "use strict";

  function apiBase() {
    var h = location.hostname;
    if (h === "localhost" || h.endsWith(".local")) return "http://localhost:8000";
    if (h === "cohns.net" || h.startsWith("www.") || h.startsWith("steve.")) return "https://api.cohns.net";
    return "https://api." + h;
  }

  function setStatus(node, text, ok) {
    node.textContent = text;
    node.classList.toggle("is-ok", ok === true);
    node.classList.toggle("is-err", ok === false);
  }

  function wireForm(form) {
    var status = form.querySelector(".form-status");
    var button = form.querySelector("button[type=submit]");
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var email = form.email.value.trim();
      if (!email) return;
      button.disabled = true;
      setStatus(status, "Sending…");
      try {
        var r = await fetch(form.action, {
          method: "POST", mode: "cors", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: email, hp: form.hp ? form.hp.value : "" }),
        });
        if (r.status === 202) {
          setStatus(status, "Check your inbox for a confirmation link.", true);
          form.email.value = "";
        } else if (r.status === 422) {
          setStatus(status, "That doesn't look like an email address.", false);
        } else if (r.status === 429) {
          setStatus(status, "Too many tries. Wait a minute and try again.", false);
        } else {
          setStatus(status, "Something went wrong. Please try again later.", false);
        }
      } catch (e) {
        setStatus(status, "Couldn't reach the server. Please try again later.", false);
      } finally {
        button.disabled = false;
      }
    });
  }

  async function tokenAction(root, path, done, failed) {
    var token = new URLSearchParams(location.search).get("t");
    var out = root.querySelector("[data-result]");
    if (!token) { out.textContent = failed; return; }
    try {
      var r = await fetch(apiBase() + path + "?token=" + encodeURIComponent(token), { method: "POST", mode: "cors" });
      out.textContent = r.ok ? done : failed;
    } catch (e) {
      out.textContent = "Couldn't reach the server. Please try the link again later.";
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll(".recipe-signup-form").forEach(wireForm);

    var confirmRoot = document.getElementById("newsletter-confirm");
    if (confirmRoot) {
      tokenAction(confirmRoot, "/newsletter/confirm",
        "You're subscribed. New recipes will come to your inbox.",
        "This confirmation link has expired or was already replaced. Sign up again from any recipe page.");
    }
    var unsubRoot = document.getElementById("newsletter-unsubscribe");
    if (unsubRoot) {
      tokenAction(unsubRoot, "/newsletter/unsubscribe",
        "You're unsubscribed. You won't get any more recipe emails.",
        "This unsubscribe link isn't valid. If you keep getting emails, reply to one and I'll take you off by hand.");
    }
  });
})();

/**
 * What the operator sees when the UI itself can't run. A plain script, loaded before the app's modules and sharing no
 * code with them: one module that doesn't compile (an agent mid-edit in packages/protocol, say) stops the whole import
 * graph, so no React, no stylesheet and no error boundary ever run. HQ may be perfectly well meanwhile.
 *
 * It says so, reloads with a growing wait until the app comes up, and offers a plain box to reach G.A.R.T.H.
 * The app calls __hqBoot.mounted() once it has rendered, and __hqBoot.crashed() from its error boundary.
 */
(function () {
  var LOAD_MS = 20000; // nothing failed, but the app still hasn't rendered: slow isn't broken on a phone, so this only says so
  var STABLE_MS = 60000; // up this long, and the next failure starts from the shortest wait again
  var MAX_RETRY_MS = 60000;
  var REPLY_POLL_MS = 3000;
  var REPLY_POLLS = 40;
  var COUNT_KEY = "hq.boot.failures";

  function failures() {
    try {
      return Number(sessionStorage.getItem(COUNT_KEY)) || 0;
    } catch (e) {
      return 0;
    }
  }
  function setFailures(n) {
    try {
      sessionStorage.setItem(COUNT_KEY, String(n));
    } catch (e) {
      /* private mode: it just retries at the shortest wait */
    }
  }
  /** 2 s, 4 s, 8 s... up to a minute. */
  function retryDelay(n) {
    return Math.min(MAX_RETRY_MS, 2000 * Math.pow(2, n));
  }

  var panel = null;
  var retryTimer = null;
  var loadTimer = null;
  var stableTimer = null;
  var waitingForReply = false;
  var up = false; // the app has rendered

  function el(id) {
    return document.getElementById(id);
  }
  function say(id, text) {
    var e = el(id);
    if (e) e.textContent = text;
  }

  function showPanel(why) {
    if (panel) return say("hq-boot-why", why);
    panel = document.createElement("div");
    panel.id = "hq-boot"; // above Vite's error overlay (99999), which would otherwise cover the message box
    panel.setAttribute("style", "position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:20px;background:#03070e;color:#dbe7f6;font:14px system-ui,sans-serif");
    panel.innerHTML =
      '<div style="max-width:440px;width:100%">' +
      '<h1 style="font-size:18px;margin:0 0 8px;color:#4fd1ff">The Headquarters screen couldn\'t load</h1>' +
      '<p id="hq-boot-why" style="margin:0 0 6px;color:#ffb547"></p>' +
      '<p id="hq-boot-status" style="margin:0 0 6px"></p>' +
      '<p id="hq-boot-retry" style="margin:0 0 16px;color:#6f839e"></p>' +
      '<label for="hq-boot-text" style="display:block;margin-bottom:6px">Message G.A.R.T.H.</label>' +
      '<textarea id="hq-boot-text" rows="3" style="width:100%;box-sizing:border-box;padding:8px;background:#060c16;color:#dbe7f6;border:1px solid #2a4a66;border-radius:6px;font:inherit"></textarea>' +
      '<button id="hq-boot-send" style="margin-top:8px;padding:6px 14px;background:#0c2233;color:#4fd1ff;border:1px solid #4fd1ff;border-radius:6px;font:inherit">Send</button>' +
      '<p id="hq-boot-sent" style="margin:10px 0 0;color:#6f839e"></p>' +
      '<p id="hq-boot-reply" style="margin:6px 0 0;white-space:pre-wrap"></p>' +
      "</div>";
    document.body.appendChild(panel);
    say("hq-boot-why", why);
    el("hq-boot-send").onclick = send;
    checkHq();
  }

  /** The UI failing says nothing about HQ: find out, so the page can say which one is down. */
  function checkHq() {
    fetch("/api/auth").then(
      function (r) {
        if (r.status === 401) return location.assign("/login");
        say("hq-boot-status", r.ok ? "Headquarters itself is running, and G.A.R.T.H. can still be reached below." : "Headquarters answered with an error (" + r.status + ").");
      },
      function () {
        say("hq-boot-status", "Headquarters isn't answering either.");
      },
    );
  }

  function channelId() {
    try {
      return localStorage.getItem("garth.channel") || "general";
    } catch (e) {
      return "general";
    }
  }

  function send() {
    var box = el("hq-boot-text");
    var text = box.value.trim();
    if (!text) return;
    var channel = channelId();
    var since = Date.now();
    waitingForReply = true;
    say("hq-boot-sent", "Sending...");
    var messageId = "boot-" + since + "-" + Math.random().toString(36).slice(2, 10);
    fetch("/api/garth", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: text, channelId: channel, messageId: messageId }) })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok || j.error) throw new Error(j.error || "HTTP " + r.status);
        });
      })
      .then(
        function () {
          box.value = "";
          say("hq-boot-sent", "Sent. Waiting for G.A.R.T.H...");
          pollReply(channel, since, REPLY_POLLS);
        },
        function (e) {
          waitingForReply = false;
          say("hq-boot-sent", "Not sent: " + e.message + ". Your message is still in the box.");
        },
      );
  }

  /** The next thing G.A.R.T.H. says in that channel. Retrying holds off until then, as a reload would lose the answer. */
  function pollReply(channel, since, left) {
    if (left <= 0) {
      waitingForReply = false;
      return say("hq-boot-sent", "No reply yet. It will be in the channel once the screen is back.");
    }
    setTimeout(function () {
      fetch("/api/state")
        .then(function (r) {
          return r.json();
        })
        .then(function (s) {
          var ch = (s.garth.channels || []).filter(function (c) {
            return c.id === channel;
          })[0];
          var said = ((ch && ch.transcript) || []).filter(function (m) {
            return m.role === "garth" && m.ts >= since;
          });
          if (!said.length) return pollReply(channel, since, left - 1);
          waitingForReply = false;
          say("hq-boot-sent", "G.A.R.T.H. says:");
          say("hq-boot-reply", said[said.length - 1].text);
        })
        .catch(function () {
          pollReply(channel, since, left - 1);
        });
    }, REPLY_POLL_MS);
  }

  /** Someone typing, or waiting on an answer, isn't interrupted: the retry waits for them. */
  function busyHere() {
    var box = el("hq-boot-text");
    return waitingForReply || !!(box && box.value.trim());
  }

  function scheduleRetry(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      if (busyHere()) {
        say("hq-boot-retry", "Trying again once you've finished here.");
        return scheduleRetry(2000);
      }
      location.reload();
    }, ms);
  }

  function fail(why) {
    clearTimeout(loadTimer);
    clearTimeout(stableTimer);
    if (retryTimer) return showPanel(why); // already counted
    var n = failures();
    setFailures(n + 1);
    var ms = retryDelay(n);
    showPanel(why);
    say("hq-boot-retry", "Trying again automatically in " + Math.round(ms / 1000) + " s.");
    scheduleRetry(ms);
  }

  window.__hqBoot = {
    /** The app rendered: nothing left to do here, unless it dies right away. */
    mounted: function () {
      up = true;
      clearTimeout(loadTimer);
      clearTimeout(retryTimer);
      retryTimer = null;
      clearTimeout(stableTimer);
      stableTimer = setTimeout(function () {
        setFailures(0);
      }, STABLE_MS);
      if (panel) {
        panel.remove();
        panel = null;
      }
    },
    crashed: function () {
      fail("Part of the screen hit an error.");
    },
  };

  // while starting: a script that can't load (the app's entry, when anything it imports fails) or code that throws as it
  // loads. Not stylesheets, fonts or images, and nothing once the app is up: its boundary handles what breaks it
  window.addEventListener(
    "error",
    function (e) {
      if (up) return;
      if (e.target && e.target.tagName === "SCRIPT") fail("Its code didn't load, most likely because it's being edited right now.");
      else if (!e.target || e.target === window) fail("Its code hit an error while starting.");
    },
    true,
  );
  loadTimer = setTimeout(function () {
    showPanel("It's taking longer than usual to start.");
  }, LOAD_MS);
})();

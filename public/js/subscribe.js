// Website subscription page helpers.
(function () {
  var handoff = document.getElementById("handoff");
  if (handoff) {
    var token = new URLSearchParams(window.location.hash.slice(1)).get("t");
    window.history.replaceState(null, "", window.location.pathname); // drop it from history
    if (!token) return window.location.replace("/subscribe");
    handoff.elements.token.value = token;
    return handoff.submit();
  }
  // Loading state + double-submit guard.
  document.querySelectorAll("form[data-once]").forEach(function (form) {
    form.addEventListener("submit", function () {
      var button = form.querySelector("button[type=submit]");
      if (!button) return;
      button.disabled = true;
      button.textContent = "Please wait…";
    });
  });
  window.addEventListener("pageshow", function (e) {
    if (e.persisted) window.location.reload();
  });
})();

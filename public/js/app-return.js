// Tries to reopen the app once. The visible button remains if the browser blocks it.
(function () {
  var link = document.getElementById("open-app");
  if (!link || !link.dataset.auto) return;
  setTimeout(function () { window.location.href = link.getAttribute("href"); }, 800);
})();

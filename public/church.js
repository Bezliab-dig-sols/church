// JAVASCRIPT

// Mobile menu
function toggleMenu() {
  document.getElementById("mobile-menu").classList.toggle("open");
}

// Sticky nav shadow
window.addEventListener("scroll", () => {
  document.getElementById("nav").classList.toggle("scrolled", window.scrollY > 10);
});

// Wire map fallback and Open in Google Maps link on contact page
document.addEventListener("DOMContentLoaded", () => {
  const page = document.getElementById("page-contact");
  if (!page) return;
  const addressEl = document.getElementById("contact-address");
  const openLink = document.getElementById("open-google-maps");
  const iframe = document.getElementById("contact-map-iframe");
  const fallback = document.getElementById("map-fallback");

  if (addressEl && openLink) {
    const addr = addressEl.innerText.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
    openLink.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}`;
  }

  if (iframe) {
    let loaded = false;
    const timeout = setTimeout(() => {
      if (!loaded) {
        iframe.style.display = "none";
        if (fallback) fallback.style.display = "block";
      }
    }, 6000);
    iframe.addEventListener("load", () => {
      loaded = true;
      clearTimeout(timeout);
      if (fallback) fallback.style.display = "none";
      iframe.style.display = "";
    });
  }
});

// Random Bible verse loader
function loadRandomVerse() {
  const verseEl = document.getElementById("inspirational-verse");
  const refEl = document.getElementById("inspirational-ref");
  if (!verseEl || !refEl) return;
  const previous = verseEl.textContent;
  verseEl.textContent = "Loading verse...";
  refEl.textContent = "";

  fetch("https://labs.bible.org/api/?passage=random&type=json")
    .then((res) => {
      if (!res.ok) throw new Error("Network response was not ok");
      return res.json();
    })
    .then((data) => {
      if (!Array.isArray(data) || data.length === 0) throw new Error("No verse returned");
      const v = data[0];
      verseEl.textContent = (v.text || "").replace(/\s+/g, " ").trim() || previous;
      refEl.textContent = `${v.bookname} ${v.chapter}:${v.verse} · ${v.version || "KJV"}`;
    })
    .catch(() => {
      verseEl.textContent = previous;
      refEl.textContent = "Matthew 18:20 · King James Version";
    });
}

document.addEventListener("DOMContentLoaded", () => {
  const page = document.getElementById("page-home");
  if (!page) return;
  loadRandomVerse();
  const decor = document.getElementById("quote-decor");
  if (decor) {
    decor.addEventListener("click", loadRandomVerse);
    decor.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        loadRandomVerse();
      }
    });
  }
  const verseBlock = document.getElementById("inspirational-verse");
  if (verseBlock) {
    verseBlock.style.cursor = "pointer";
    verseBlock.addEventListener("click", loadRandomVerse);
  }
});

// Events filter
let currentCat = "all";
function filterEvents(cat, btn) {
  if (cat !== undefined) currentCat = cat;
  if (btn) {
    document.querySelectorAll("#page-events .filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
  }
  const search = document.getElementById("event-search")?.value?.toLowerCase() || "";
  document.querySelectorAll("#events-grid .event-card").forEach((card) => {
    const matchCat = currentCat === "all" || card.dataset.cat === currentCat;
    const matchSearch = !search || card.innerText.toLowerCase().includes(search);
    card.style.display = matchCat && matchSearch ? "" : "none";
  });
}

// Sermons filter
function filterSermons(cat, btn) {
  const container = document.getElementById("page-sermons");
  if (!container) return;
  const activeCat = cat || container.querySelector(".filter-btn.active")?.dataset.cat || "all";
  if (btn) {
    container.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
  }
  const search = (document.getElementById("sermon-search")?.value || "").toLowerCase();
  container.querySelectorAll("#sermon-list .sermon-item").forEach((item) => {
    const matchCat = activeCat === "all" || item.dataset.cat === activeCat;
    const matchSearch = !search || item.innerText.toLowerCase().includes(search);
    item.style.display = matchCat && matchSearch ? "" : "none";
  });
}

// Resources filter
function filterResources(cat, btn) {
  const container = document.getElementById("page-resources");
  if (!container) return;
  const activeCat = cat || container.querySelector(".filter-btn.active")?.dataset.cat || "all";
  if (btn) {
    container.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
  }
  const search = (document.getElementById("resource-search")?.value || "").toLowerCase();
  container.querySelectorAll("#resource-grid .resource-card").forEach((card) => {
    const matchCat = activeCat === "all" || card.dataset.cat === activeCat;
    const matchSearch = !search || card.innerText.toLowerCase().includes(search);
    card.style.display = matchCat && matchSearch ? "" : "none";
  });
}

// Admin panel navigation
function showAdminPanel(id, navItem) {
  document.querySelectorAll(".admin-panel").forEach((p) => p.classList.remove("active"));
  document.getElementById("panel-" + id)?.classList.add("active");
  document.querySelectorAll(".admin-nav-item").forEach((n) => n.classList.remove("active"));
  if (navItem) navItem.classList.add("active");
  else document.querySelector(`[data-panel="${id}"]`)?.classList.add("active");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// Generic API helpers
async function apiRequest(url, options = {}) {
  const res = await fetch(url, options);
  let result = {};
  try {
    result = await res.json();
  } catch (_) {}
  if (!res.ok) throw new Error(result.error || result.message || "Request failed");
  return result;
}
async function apiPost(url, body) {
  return apiRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function apiDelete(url) {
  return apiRequest(url, { method: "DELETE" });
}

function handleActionError(err) {
  console.error(err);
  alert(err.message || "Something went wrong. Please try again.");
}

// Admin: Announcements
async function saveAnnouncement() {
  const title = document.getElementById("ann-title").value.trim();
  const body = document.getElementById("ann-body").value.trim();
  const color = document.getElementById("ann-color").value;
  if (!title || !body) return alert("Title and body are required.");
  try {
    await apiPost("/admin/announcements", { title, body, color });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function deleteAnnouncement(id) {
  if (!confirm("Delete this announcement?")) return;
  try {
    await apiDelete("/admin/announcements/" + id);
    location.reload();
  } catch (err) { handleActionError(err); }
}

// Admin: Events
async function saveEvent() {
  const title = document.getElementById("evt-title").value.trim();
  const category = document.getElementById("evt-category").value;
  const date = document.getElementById("evt-date").value.trim();
  const venue = document.getElementById("evt-venue").value.trim();
  const description = document.getElementById("evt-desc").value.trim();
  if (!title || !date || !venue) return alert("Title, date, and venue are required.");
  try {
    await apiPost("/admin/events", { title, category, date, venue, description });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function deleteEvent(id) {
  if (!confirm("Delete this event?")) return;
  try {
    await apiDelete("/admin/events/" + id);
    location.reload();
  } catch (err) { handleActionError(err); }
}

// Admin: Sermons
async function saveSermon() {
  const title = document.getElementById("ser-title").value.trim();
  const speaker = document.getElementById("ser-speaker").value.trim();
  const date = document.getElementById("ser-date").value.trim();
  const category = document.getElementById("ser-category").value;
  const mediaUrl = document.getElementById("ser-media").value.trim();
  if (!title || !speaker || !date) return alert("Title, speaker, and date are required.");
  try {
    await apiPost("/admin/sermons", { title, speaker, date, category, mediaUrl });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function deleteSermon(id) {
  if (!confirm("Delete this sermon?")) return;
  try {
    await apiDelete("/admin/sermons/" + id);
    location.reload();
  } catch (err) { handleActionError(err); }
}

// Admin: File upload
async function uploadFile() {
  const fileInput = document.getElementById("upload-file");
  const title = document.getElementById("upload-title").value.trim();
  const category = document.getElementById("upload-category").value;
  const desc = document.getElementById("upload-desc").value.trim();

  if (!fileInput.files.length) return alert("Please select a file.");
  if (!title) return alert("Please enter a file title.");

  const form = new FormData();
  form.append("file", fileInput.files[0]);
  form.append("title", title);
  form.append("category", category);
  form.append("description", desc);

  const btn = document.getElementById("upload-btn");
  btn.textContent = "Uploading…";
  btn.disabled = true;

  try {
    const result = await apiRequest("/admin/resources/upload", { method: "POST", body: form });
    if (result.success) location.reload();
    else throw new Error(result.error || "Upload failed");
  } catch (err) {
    alert("Upload error: " + err.message);
    btn.textContent = "Upload & Publish";
    btn.disabled = false;
  }
}

async function deleteResource(id) {
  if (!confirm("Delete this resource and its file?")) return;
  try {
    await apiDelete("/admin/resources/" + id);
    location.reload();
  } catch (err) { handleActionError(err); }
}

// Admin: Daily readings
async function saveReading() {
  const readingDate = document.getElementById("read-date").value;
  const title = document.getElementById("read-title").value.trim();
  const passage = document.getElementById("read-passage").value.trim();
  const verse = document.getElementById("read-verse").value.trim();
  const body = document.getElementById("read-body").value.trim();
  const prayer = document.getElementById("read-prayer").value.trim();
  if (!readingDate || !title || !passage || !body)
    return alert("Date, title, passage, and reflection are required.");
  try {
    await apiPost("/admin/daily-readings", { readingDate, title, passage, verse, body, prayer });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function deleteReading(id) {
  if (!confirm("Delete this daily reading?")) return;
  try {
    await apiDelete("/admin/daily-readings/" + id);
    location.reload();
  } catch (err) { handleActionError(err); }
}

// Admin: Manual payment verification
async function verifyDonation(reference, btn) {
  btn.disabled = true;
  btn.textContent = "Verifying…";
  try {
    const result = await apiPost(`/admin/donations/${encodeURIComponent(reference)}/verify`, {});
    if (result.success) location.reload();
    else throw new Error(result.error || "Not yet confirmed by Flutterwave");
  } catch (err) {
    alert(err.message);
    btn.disabled = false;
    btn.textContent = "Verify";
  }
}

// Admin: Daily Reading subscriptions
async function saveAppPlan(id) {
  const body = {
    durationMonths: Number(document.getElementById("plan-duration-" + id).value),
    amountMinorUnits: Number(document.getElementById("plan-amount-" + id).value),
    active: document.getElementById("plan-active-" + id).checked,
  };
  try {
    await apiPost("/admin/app/plans/" + id, body);
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function adminVerifySubscription(id, btn) {
  btn.disabled = true;
  btn.textContent = "Verifying…";
  try {
    await apiPost("/admin/app/subscriptions/" + id + "/verify", {});
    location.reload();
  } catch (err) { handleActionError(err); btn.disabled = false; btn.textContent = "Verify"; }
}

async function adminRevokeSubscription(id) {
  const reason = prompt("Reason for revoking this subscription (optional):") || "Revoked by administrator";
  try {
    await apiPost("/admin/app/subscriptions/" + id + "/revoke", { reason });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function adminRevokeDevice(id) {
  if (!confirm("Revoke this device and its bound sessions?")) return;
  try {
    await apiPost("/admin/app/devices/" + id + "/revoke", {});
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function adminRecoveryCode(userId) {
  if (!confirm("Generate a one-time recovery code? It will be shown once and expires in 1 hour.")) return;
  try {
    const result = await apiPost("/admin/app/users/" + userId + "/recovery-code", {});
    alert("One-time recovery code (show to the account owner): " + result.recoveryCode);
  } catch (err) { handleActionError(err); }
}

async function adminSetUserStatus(userId, status) {
  try {
    await apiPost("/admin/app/users/" + userId + "/status", { status });
    location.reload();
  } catch (err) { handleActionError(err); }
}

async function adminSetCountry(userId) {
  try {
    await apiPost("/admin/app/users/" + userId + "/country", { countryCode: "NG", verified: true });
    location.reload();
  } catch (err) { handleActionError(err); }
}

function filterAdminTable(inputId, tableId) {
  const term = (document.getElementById(inputId)?.value || "").toLowerCase().trim();
  const rows = document.querySelectorAll("#" + tableId + " tbody tr");
  rows.forEach((row) => {
    row.style.display = !term || row.innerText.toLowerCase().includes(term) ? "" : "none";
  });
}

// Giving form: preset amounts + client-side validation
document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("give-form");
  if (!form) return;
  const amountInput = document.getElementById("give-amount");
  const min = Number(amountInput.min) || 100;
  const max = Number(amountInput.max) || 1000000;
  const submitBtn = document.getElementById("give-submit");

  document.querySelectorAll("#preset-amounts .preset-amount").forEach((btn) => {
    btn.addEventListener("click", () => {
      amountInput.value = btn.dataset.amount;
      document.querySelectorAll("#preset-amounts .preset-amount").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  amountInput.addEventListener("input", () => {
    document.querySelectorAll("#preset-amounts .preset-amount").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.amount) === Number(amountInput.value));
    });
  });

  form.addEventListener("submit", (e) => {
    const amount = Number(amountInput.value);
    if (!Number.isFinite(amount) || amount < min || amount > max) {
      e.preventDefault();
      alert(`Please enter an amount between ₦${min.toLocaleString("en-NG")} and ₦${max.toLocaleString("en-NG")}.`);
      amountInput.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa fa-spinner fa-spin" aria-hidden="true" style="margin-right:8px"></i>Connecting to payment gateway…';
  });
});

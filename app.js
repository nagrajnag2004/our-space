const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;
const SIGNED_URL_TTL_SECONDS = 3600;
const MAX_BACKDROP_PHOTOS = 10;
const BACKDROP_INTERVAL_KEY = "our-space-bg-interval";
const DEFAULT_BACKDROP_INTERVAL_MS = 12000;

let supabaseClient = null;
let currentSession = null;
let currentRole = null;
let realtimeChannel = null;
let unreadPartnerUpdates = 0;
let authCheckSeq = 0;

let bgTimer = null;
let bgQueue = [];
let bgActiveLayer = 0;
let bgCurrentPath = null;
let bgIntervalMs = loadBackdropInterval();

const state = {
  reels: [],
  daily: [],
  photos: [],
  backgrounds: []
};

const signedUrlCache = new Map();

function loadBackdropInterval() {
  try {
    const val = Number(localStorage.getItem(BACKDROP_INTERVAL_KEY));
    return [8000, 12000, 20000, 30000, 60000].includes(val) ? val : DEFAULT_BACKDROP_INTERVAL_MS;
  } catch {
    return DEFAULT_BACKDROP_INTERVAL_MS;
  }
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

function validUrl(value) {
  try {
    const u = new URL(value);
    return ["http:", "https:"].includes(u.protocol);
  } catch {
    return false;
  }
}

function niceTime(isoOrTimestamp) {
  return new Date(isoOrTimestamp).toLocaleString([], {
    hour: "numeric",
    minute: "2-digit",
    day: "numeric",
    month: "short"
  });
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove("show"), 2600);
}

async function resolveConfig() {
  const inline = window.OUR_SPACE_CONFIG || {};
  if (inline.supabaseUrl && inline.supabaseAnonKey) {
    return {
      supabaseUrl: inline.supabaseUrl.trim(),
      supabaseAnonKey: inline.supabaseAnonKey.trim()
    };
  }

  try {
    const res = await fetch("/api/env", { cache: "no-store" });
    if (res.ok) {
      const env = await res.json();
      if (env.supabaseUrl && env.supabaseAnonKey) {
        return {
          supabaseUrl: env.supabaseUrl.trim(),
          supabaseAnonKey: env.supabaseAnonKey.trim()
        };
      }
    }
  } catch {
    // Ignore when running purely statically without /api/env.
  }

  return { supabaseUrl: "", supabaseAnonKey: "" };
}

function setViewState(viewName) {
  const authGate = document.getElementById("auth-gate");
  const deniedGate = document.getElementById("denied-gate");
  const appContent = document.getElementById("app-content");
  const badge = document.getElementById("member-badge");
  const backdropBtn = document.getElementById("backdrop-button");
  const notifBtn = document.getElementById("notification-button");
  const signoutBtn = document.getElementById("signout-button");

  authGate.classList.toggle("hidden", viewName !== "auth");
  deniedGate.classList.toggle("hidden", viewName !== "denied");
  appContent.classList.toggle("hidden", viewName !== "app");

  const isAuthorized = viewName === "app";
  badge.classList.toggle("hidden", !isAuthorized);
  backdropBtn.classList.toggle("hidden", !isAuthorized);
  notifBtn.classList.toggle("hidden", !isAuthorized);
  signoutBtn.classList.toggle("hidden", !isAuthorized);
  if (!isAuthorized) {
    document.getElementById("backdrop-modal").classList.add("hidden");
  }
}

function applyColumnPermissions(role) {
  document.getElementById("member-badge").textContent =
    role === "her" ? "Her ♡" : "Me ♡";

  document.querySelectorAll("[data-you-pill]").forEach((pill) => {
    pill.classList.toggle("hidden", pill.dataset.youPill !== role);
  });

  document.querySelectorAll("form[data-person]").forEach((form) => {
    form.classList.toggle("hidden", form.dataset.person !== role);
  });
}

function pruneLocalExpired() {
  const now = Date.now();
  state.daily = state.daily.filter((item) => new Date(item.expires_at).getTime() > now);
  state.photos = state.photos.filter((item) => new Date(item.expires_at).getTime() > now);
}

function renderReels(person) {
  const target = document.getElementById(`${person}-reels`);
  const items = state.reels
    .filter((x) => x.person === person)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  target.innerHTML = items.length
    ? items.map((item) => {
        const canDelete = item.person === currentRole;
        return `
          <div class="reel-card">
            <a href="${escapeHTML(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHTML(item.url)}</a>
            <div class="card-meta">
              <span>Shared by ${person === "her" ? "her" : "me"} · ${niceTime(item.created_at)}</span>
              ${canDelete ? `<button class="delete-button" data-delete="reel" data-id="${escapeHTML(item.id)}">Delete</button>` : ""}
            </div>
          </div>`;
      }).join("")
    : `<div class="empty">${person === "her" ? "Her" : "My"} shared reels will appear here.</div>`;
}

function renderDaily(person) {
  const target = document.getElementById(`${person}-daily`);
  const items = state.daily
    .filter((x) => x.person === person)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  target.innerHTML = items.length
    ? items.map((item) => {
        const canDelete = item.person === currentRole;
        return `
          <div class="daily-card">
            <p>${escapeHTML(item.text)}</p>
            <div class="card-meta">
              <span>${niceTime(item.created_at)} · expires in 24h</span>
              ${canDelete ? `<button class="delete-button" data-delete="daily" data-id="${escapeHTML(item.id)}">Delete</button>` : ""}
            </div>
          </div>`;
      }).join("")
    : `<div class="empty">No updates shared yet today.</div>`;
}

function renderPhotos(person) {
  const target = document.getElementById(`${person}-photo`);
  const item = state.photos
    .filter((x) => x.person === person)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];

  if (item) {
    const canDelete = item.person === currentRole;
    const cached = signedUrlCache.get(item.storage_path);
    const imgSrc = cached ? cached.url : "";
    target.innerHTML = `
      <div class="photo-card">
        ${imgSrc ? `<img src="${escapeHTML(imgSrc)}" alt="Daily photo shared by ${person === "her" ? "her" : "me"}" loading="lazy" />` : `<div class="empty">Loading photo…</div>`}
        ${item.caption ? `<p class="photo-caption">${escapeHTML(item.caption)}</p>` : ""}
        <div class="card-meta">
          <span>Shared ${niceTime(item.created_at)} · expires in 24h</span>
          ${canDelete ? `<button class="delete-button" data-delete="photo" data-id="${escapeHTML(item.id)}" data-path="${escapeHTML(item.storage_path)}">Delete</button>` : ""}
        </div>
      </div>`;
  } else {
    target.innerHTML = `<div class="empty">Today's photo will appear here.</div>`;
  }

  const form = document.querySelector(`.photo-form[data-person="${person}"]`);
  if (!form) return;

  const alreadyPosted = Boolean(item);
  const uploadBox = form.querySelector(".upload-box");
  const fileInput = form.querySelector('input[type="file"]');
  const captionInput = form.querySelector(".caption-input");
  const submit = form.querySelector("button");

  uploadBox.classList.toggle("disabled", alreadyPosted);
  fileInput.disabled = alreadyPosted;
  captionInput.disabled = alreadyPosted;
  submit.disabled = alreadyPosted;
  submit.textContent = alreadyPosted ? "Photo shared for today" : "Share photo";
}

function renderAll() {
  pruneLocalExpired();
  ["her", "me"].forEach((person) => {
    renderReels(person);
    renderDaily(person);
    renderPhotos(person);
  });
  renderBackdropManager();
}

function shufflePaths(paths, avoidFirst) {
  const arr = [...paths];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  if (arr.length > 1 && avoidFirst && arr[0] === avoidFirst) {
    [arr[0], arr[arr.length - 1]] = [arr[arr.length - 1], arr[0]];
  }
  return arr;
}

function stopBackdropPlayback() {
  clearInterval(bgTimer);
  bgTimer = null;
  bgQueue = [];
  bgCurrentPath = null;
  document.body.classList.remove("has-backdrop");
  document.getElementById("bg-layer-0").classList.remove("active");
  document.getElementById("bg-layer-1").classList.remove("active");
  document.getElementById("bg-layer-0").style.backgroundImage = "";
  document.getElementById("bg-layer-1").style.backgroundImage = "";
}

function showBackdropPath(path) {
  const cached = signedUrlCache.get(path);
  if (!cached?.url) return;

  const targetUrl = cached.url;
  const loader = new Image();
  loader.onload = () => {
    if (!currentRole) return;
    const nextLayerIndex = 1 - bgActiveLayer;
    const nextLayer = document.getElementById(`bg-layer-${nextLayerIndex}`);
    const prevLayer = document.getElementById(`bg-layer-${bgActiveLayer}`);

    nextLayer.style.backgroundImage = `url("${targetUrl}")`;
    // Force reflow so transform/opacity transition starts cleanly on the newly revealed layer.
    void nextLayer.offsetWidth;
    nextLayer.classList.add("active");
    prevLayer.classList.remove("active");

    bgActiveLayer = nextLayerIndex;
    bgCurrentPath = path;
    document.body.classList.add("has-backdrop");
    renderBackdropManager();
  };
  loader.src = targetUrl;
}

function advanceBackdrop() {
  const validPaths = state.backgrounds
    .map((b) => b.storage_path)
    .filter((path) => Boolean(signedUrlCache.get(path)?.url));

  if (validPaths.length === 0) {
    stopBackdropPlayback();
    return;
  }

  if (validPaths.length === 1) {
    if (bgCurrentPath !== validPaths[0]) {
      showBackdropPath(validPaths[0]);
    }
    return;
  }

  bgQueue = bgQueue.filter((path) => validPaths.includes(path));
  if (bgQueue.length === 0) {
    bgQueue = shufflePaths(validPaths, bgCurrentPath);
  }

  const nextPath = bgQueue.shift();
  showBackdropPath(nextPath);
}

function restartBackdropTimer() {
  clearInterval(bgTimer);
  bgTimer = null;
  if (!currentRole || state.backgrounds.length <= 1) return;
  bgTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      advanceBackdrop();
    }
  }, bgIntervalMs);
}

function syncBackdropPlayback() {
  if (!currentRole || state.backgrounds.length === 0) {
    stopBackdropPlayback();
    return;
  }

  const validPaths = state.backgrounds.map((b) => b.storage_path);
  if (!bgCurrentPath || !validPaths.includes(bgCurrentPath)) {
    bgQueue = shufflePaths(validPaths, null);
    advanceBackdrop();
  }
  restartBackdropTimer();
}

function renderBackdropManager() {
  const countEl = document.getElementById("backdrop-count");
  const gridEl = document.getElementById("backdrop-grid");
  const uploadBox = document.getElementById("backdrop-upload-box");
  const fileInput = document.getElementById("backdrop-file-input");
  const uploadTitle = document.getElementById("backdrop-upload-title");
  const shuffleBtn = document.getElementById("backdrop-shuffle-now");
  if (!countEl || !gridEl) return;

  const count = state.backgrounds.length;
  const full = count >= MAX_BACKDROP_PHOTOS;

  countEl.textContent = `${count} / ${MAX_BACKDROP_PHOTOS} photos`;
  uploadBox.classList.toggle("disabled", full);
  fileInput.disabled = full;
  uploadTitle.textContent = full ? "10 photos reached (remove one to swap)" : "Add background photos";
  shuffleBtn.disabled = count < 2;

  gridEl.innerHTML = count
    ? state.backgrounds.map((item) => {
        const cached = signedUrlCache.get(item.storage_path);
        const isCurrent = item.storage_path === bgCurrentPath;
        return `
          <div class="backdrop-thumb ${isCurrent ? "current" : ""}">
            ${cached?.url ? `<img src="${escapeHTML(cached.url)}" alt="Shared backdrop photo" loading="lazy" />` : ""}
            <button class="backdrop-remove" type="button" data-delete="backdrop" data-id="${escapeHTML(item.id)}" data-path="${escapeHTML(item.storage_path)}" aria-label="Remove background photo">×</button>
          </div>`;
      }).join("")
    : `<div class="empty">No background photos yet. Add up to 10 to start shuffling ♡</div>`;
}

async function ensureSignedUrls(photos) {
  const now = Date.now();
  const needed = photos
    .map((p) => p.storage_path)
    .filter((path) => {
      const cached = signedUrlCache.get(path);
      return !cached || cached.expiresAt - 60_000 <= now;
    });

  if (needed.length === 0) return;

  const { data, error } = await supabaseClient.storage
    .from("moments")
    .createSignedUrls(needed, SIGNED_URL_TTL_SECONDS);

  if (error || !Array.isArray(data)) return;

  const cacheExpiry = now + SIGNED_URL_TTL_SECONDS * 1000;
  data.forEach((entry) => {
    if (entry.path && entry.signedUrl) {
      signedUrlCache.set(entry.path, { url: entry.signedUrl, expiresAt: cacheExpiry });
    }
  });
}

async function refreshData() {
  if (!supabaseClient || !currentRole) return;

  const [reelsRes, dailyRes, photosRes, backgroundsRes] = await Promise.all([
    supabaseClient.from("reels").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("daily_posts").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("daily_photos").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("background_photos").select("*").order("created_at", { ascending: false })
  ]);

  if (reelsRes.error || dailyRes.error || photosRes.error || backgroundsRes.error) {
    toast("Could not refresh right now.");
    return;
  }

  state.reels = reelsRes.data || [];
  state.daily = dailyRes.data || [];
  state.photos = photosRes.data || [];
  state.backgrounds = backgroundsRes.data || [];

  await ensureSignedUrls([...state.photos, ...state.backgrounds]);
  renderAll();
  syncBackdropPlayback();
}

function updateNotificationIndicator() {
  const dot = document.getElementById("notification-dot");
  dot.classList.toggle("hidden", unreadPartnerUpdates === 0);
}

function unsubscribeRealtime() {
  if (realtimeChannel && supabaseClient) {
    supabaseClient.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
}

function subscribeRealtime() {
  unsubscribeRealtime();
  if (!supabaseClient || !currentRole) return;

  const handleChange = async (payload, label) => {
    if (payload.eventType === "INSERT" && payload.new?.person && payload.new.person !== currentRole) {
      unreadPartnerUpdates += 1;
      updateNotificationIndicator();
      toast(`New ${label} shared ♡`);
    }
    await refreshData();
  };

  realtimeChannel = supabaseClient
    .channel("our-space-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "reels" }, (p) => handleChange(p, "reel"))
    .on("postgres_changes", { event: "*", schema: "public", table: "daily_posts" }, (p) => handleChange(p, "thought"))
    .on("postgres_changes", { event: "*", schema: "public", table: "daily_photos" }, (p) => handleChange(p, "photo"))
    .on("postgres_changes", { event: "*", schema: "public", table: "background_photos" }, () => refreshData())
    .subscribe();
}

async function handleSession(session) {
  if (session && currentSession?.user?.id === session.user.id && currentRole) {
    currentSession = session;
    return;
  }

  const seq = ++authCheckSeq;
  currentSession = session;
  currentRole = null;

  if (!session) {
    unsubscribeRealtime();
    stopBackdropPlayback();
    state.reels = [];
    state.daily = [];
    state.photos = [];
    state.backgrounds = [];
    signedUrlCache.clear();
    setViewState("auth");
    return;
  }

  const { data: member, error } = await supabaseClient
    .from("allowed_members")
    .select("role")
    .maybeSingle();
  if (seq !== authCheckSeq) return;

  const role = member?.role || null;
  if (error || !role) {
    unsubscribeRealtime();
    stopBackdropPlayback();
    document.getElementById("denied-email").textContent = session.user?.email || "unknown account";
    setViewState("denied");
    return;
  }

  currentRole = role;
  applyColumnPermissions(role);
  setViewState("app");
  await refreshData();
  subscribeRealtime();
}

function compressImage(file) {
  return new Promise((resolve) => {
    if (!file.type.startsWith("image/") || file.type === "image/gif") {
      resolve(file);
      return;
    }

    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(img.width, img.height));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(file);
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob || (blob.size >= file.size && file.size <= MAX_IMAGE_BYTES)) {
            resolve(file);
            return;
          }
          resolve(new File([blob], "moment.jpg", { type: "image/jpeg" }));
        },
        "image/jpeg",
        0.85
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };

    img.src = objectUrl;
  });
}

function bindUIEvents() {
  document.getElementById("today-label").textContent = new Date().toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric"
  });

  document.querySelectorAll(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((x) => {
        const active = x === button;
        x.classList.toggle("active", active);
        x.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".view").forEach((x) => {
        x.classList.toggle("active", x.id === `${button.dataset.view}-view`);
      });
    });
  });

  document.getElementById("google-signin-button").addEventListener("click", async () => {
    if (!supabaseClient) return toast("Configure Supabase first.");
    const { error } = await supabaseClient.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin }
    });
    if (error) toast(error.message);
  });

  document.getElementById("magic-link-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!supabaseClient) return toast("Configure Supabase first.");

    const emailInput = document.getElementById("magic-email");
    const submitBtn = document.getElementById("magic-submit-button");
    const statusEl = document.getElementById("auth-status");
    const email = emailInput.value.trim();
    if (!email) return;

    submitBtn.disabled = true;
    statusEl.textContent = "Sending link…";

    const { error } = await supabaseClient.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: window.location.origin }
    });

    submitBtn.disabled = false;
    if (error) {
      statusEl.textContent = error.message;
      return;
    }

    statusEl.textContent = "Magic link sent! Open it from your email on this device.";
    emailInput.value = "";
  });

  const signOut = async () => {
    if (!supabaseClient) return;
    await supabaseClient.auth.signOut();
    toast("Signed out.");
  };

  document.getElementById("signout-button").addEventListener("click", signOut);
  document.getElementById("denied-signout-button").addEventListener("click", signOut);

  document.getElementById("notification-button").addEventListener("click", () => {
    if (unreadPartnerUpdates > 0) {
      const count = unreadPartnerUpdates;
      unreadPartnerUpdates = 0;
      updateNotificationIndicator();
      toast(`${count} new ${count === 1 ? "moment" : "moments"} shared while you were here ♡`);
    } else {
      toast("You're all caught up ♡");
    }
  });

  document.querySelectorAll(".share-form").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentRole || form.dataset.person !== currentRole) return;

      const input = form.querySelector("input");
      const url = input.value.trim();
      if (!validUrl(url)) return toast("Please paste a valid web link.");

      const submitBtn = form.querySelector("button");
      submitBtn.disabled = true;
      const { error } = await supabaseClient
        .from("reels")
        .insert({ person: currentRole, url });
      submitBtn.disabled = false;

      if (error) return toast("Could not add reel.");
      input.value = "";
      await refreshData();
      toast("Reel added to your shared space ♡");
    });
  });

  document.querySelectorAll(".daily-form").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentRole || form.dataset.person !== currentRole) return;

      const textarea = form.querySelector("textarea");
      const text = textarea.value.trim();
      if (!text) return;

      const submitBtn = form.querySelector("button");
      submitBtn.disabled = true;
      const { error } = await supabaseClient
        .from("daily_posts")
        .insert({ person: currentRole, text });
      submitBtn.disabled = false;

      if (error) return toast("Could not share your thought.");
      textarea.value = "";
      await refreshData();
      toast("Your day has been shared ♡");
    });
  });

  document.querySelectorAll(".photo-form").forEach((form) => {
    const fileInput = form.querySelector('input[type="file"]');
    const fileLabel = form.querySelector("[data-file-label]");
    fileInput.addEventListener("change", () => {
      const file = fileInput.files[0];
      fileLabel.textContent = file ? file.name : "One photo per 24-hour period";
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentRole || form.dataset.person !== currentRole) return;

      const file = fileInput.files[0];
      if (!file) return toast("Choose a picture first.");
      if (!file.type.startsWith("image/")) return toast("Please choose an image.");

      const submitBtn = form.querySelector("button");
      submitBtn.disabled = true;
      submitBtn.textContent = "Uploading…";

      let succeeded = false;
      try {
        const uploadFile = await compressImage(file);
        if (uploadFile.size > MAX_IMAGE_BYTES) {
          toast("Please choose an image under 5 MB.");
          return;
        }

        const ext = (uploadFile.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
        const fileId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const storagePath = `${currentRole}/${fileId}.${ext}`;

        const { error: uploadError } = await supabaseClient.storage
          .from("moments")
          .upload(storagePath, uploadFile, { contentType: uploadFile.type, upsert: false });

        if (uploadError) {
          toast("Upload failed: " + uploadError.message);
          return;
        }

        const caption = form.querySelector(".caption-input").value.trim() || null;
        const { error: insertError } = await supabaseClient
          .from("daily_photos")
          .insert({ person: currentRole, storage_path: storagePath, caption });

        if (insertError) {
          await supabaseClient.storage.from("moments").remove([storagePath]);
          toast("One photo per 24 hours.");
          return;
        }

        succeeded = true;
        form.reset();
        fileLabel.textContent = "One photo per 24-hour period";
        await refreshData();
        toast("Today's moment has been shared ♡");
      } finally {
        if (!succeeded) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Share photo";
        }
      }
    });
  });

  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-delete]");
    if (!button || !currentRole) return;

    const type = button.dataset.delete;
    const itemId = button.dataset.id;
    const table =
      type === "reel" ? "reels" :
      type === "daily" ? "daily_posts" :
      type === "backdrop" ? "background_photos" :
      "daily_photos";

    button.disabled = true;
    const { error } = await supabaseClient.from(table).delete().eq("id", itemId);
    if (error) {
      button.disabled = false;
      toast("Could not remove item.");
      return;
    }

    if ((type === "photo" || type === "backdrop") && button.dataset.path) {
      await supabaseClient.storage.from("moments").remove([button.dataset.path]);
      signedUrlCache.delete(button.dataset.path);
    }

    await refreshData();
    toast("Removed from your space.");
  });

  const backdropModal = document.getElementById("backdrop-modal");
  const openBackdropModal = () => {
    renderBackdropManager();
    backdropModal.classList.remove("hidden");
  };
  const closeBackdropModal = () => backdropModal.classList.add("hidden");

  document.getElementById("backdrop-button").addEventListener("click", openBackdropModal);
  document.getElementById("backdrop-close-button").addEventListener("click", closeBackdropModal);
  backdropModal.addEventListener("click", (event) => {
    if (event.target === backdropModal) closeBackdropModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !backdropModal.classList.contains("hidden")) {
      closeBackdropModal();
    }
  });

  const intervalSelect = document.getElementById("backdrop-interval");
  intervalSelect.value = String(bgIntervalMs);
  intervalSelect.addEventListener("change", () => {
    bgIntervalMs = Number(intervalSelect.value) || DEFAULT_BACKDROP_INTERVAL_MS;
    try {
      localStorage.setItem(BACKDROP_INTERVAL_KEY, String(bgIntervalMs));
    } catch {
      // Ignore storage errors in private browsing.
    }
    restartBackdropTimer();
    toast("Backdrop shuffle speed updated ♡");
  });

  document.getElementById("backdrop-shuffle-now").addEventListener("click", () => {
    advanceBackdrop();
    restartBackdropTimer();
  });

  const backdropFileInput = document.getElementById("backdrop-file-input");
  backdropFileInput.addEventListener("change", async () => {
    if (!currentRole) return;
    const chosen = Array.from(backdropFileInput.files || []).filter((f) => f.type.startsWith("image/"));
    backdropFileInput.value = "";
    if (chosen.length === 0) return;

    const remaining = Math.max(0, MAX_BACKDROP_PHOTOS - state.backgrounds.length);
    if (remaining === 0) {
      toast("You already have 10 background photos.");
      return;
    }

    const batch = chosen.slice(0, remaining);
    if (chosen.length > remaining) {
      toast(`Uploading ${batch.length} photo(s) to reach the 10-photo limit.`);
    } else {
      toast(`Uploading ${batch.length} backdrop photo${batch.length > 1 ? "s" : ""}…`);
    }

    let uploadedCount = 0;
    for (const file of batch) {
      const uploadFile = await compressImage(file);
      if (uploadFile.size > MAX_IMAGE_BYTES) {
        toast(`Skipped ${file.name} (over 5 MB).`);
        continue;
      }

      const ext = (uploadFile.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      const fileId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const storagePath = `backgrounds/${fileId}.${ext}`;

      const { error: uploadError } = await supabaseClient.storage
        .from("moments")
        .upload(storagePath, uploadFile, { contentType: uploadFile.type, upsert: false });

      if (uploadError) {
        toast("Upload failed: " + uploadError.message);
        continue;
      }

      const { error: insertError } = await supabaseClient
        .from("background_photos")
        .insert({ person: currentRole, storage_path: storagePath });

      if (insertError) {
        await supabaseClient.storage.from("moments").remove([storagePath]);
        toast("Reached the 10-photo backdrop limit.");
        break;
      }

      uploadedCount += 1;
    }

    if (uploadedCount > 0) {
      await refreshData();
      toast(`${uploadedCount} backdrop photo${uploadedCount > 1 ? "s" : ""} added ♡`);
    }
  });
}

async function init() {
  bindUIEvents();

  const { supabaseUrl, supabaseAnonKey } = await resolveConfig();
  if (!supabaseUrl || !supabaseAnonKey || !window.supabase) {
    document.getElementById("setup-warning").classList.remove("hidden");
    document.getElementById("google-signin-button").disabled = true;
    document.getElementById("magic-submit-button").disabled = true;
    setViewState("auth");
    return;
  }

  supabaseClient = window.supabase.createClient(supabaseUrl, supabaseAnonKey);

  supabaseClient.auth.onAuthStateChange((_event, session) => {
    handleSession(session);
  });

  const { data } = await supabaseClient.auth.getSession();
  await handleSession(data.session);

  setInterval(() => {
    if (currentRole) renderAll();
  }, 60 * 1000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && currentRole) {
      refreshData();
    }
  });
}

init();

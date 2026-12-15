const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;
const SIGNED_URL_TTL_SECONDS = 3600;

let supabaseClient = null;
let currentSession = null;
let currentRole = null;
let realtimeChannel = null;
let unreadPartnerUpdates = 0;
let authCheckSeq = 0;

const state = {
  reels: [],
  daily: [],
  photos: []
};

const signedUrlCache = new Map();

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
  const notifBtn = document.getElementById("notification-button");
  const signoutBtn = document.getElementById("signout-button");

  authGate.classList.toggle("hidden", viewName !== "auth");
  deniedGate.classList.toggle("hidden", viewName !== "denied");
  appContent.classList.toggle("hidden", viewName !== "app");

  const isAuthorized = viewName === "app";
  badge.classList.toggle("hidden", !isAuthorized);
  notifBtn.classList.toggle("hidden", !isAuthorized);
  signoutBtn.classList.toggle("hidden", !isAuthorized);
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

  const [reelsRes, dailyRes, photosRes] = await Promise.all([
    supabaseClient.from("reels").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("daily_posts").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("daily_photos").select("*").order("created_at", { ascending: false })
  ]);

  if (reelsRes.error || dailyRes.error || photosRes.error) {
    toast("Could not refresh right now.");
    return;
  }

  state.reels = reelsRes.data || [];
  state.daily = dailyRes.data || [];
  state.photos = photosRes.data || [];

  await ensureSignedUrls(state.photos);
  renderAll();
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
    state.reels = [];
    state.daily = [];
    state.photos = [];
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
    const table = type === "reel" ? "reels" : type === "daily" ? "daily_posts" : "daily_photos";

    button.disabled = true;
    const { error } = await supabaseClient.from(table).delete().eq("id", itemId);
    if (error) {
      button.disabled = false;
      toast("Could not remove item.");
      return;
    }

    if (type === "photo" && button.dataset.path) {
      await supabaseClient.storage.from("moments").remove([button.dataset.path]);
      signedUrlCache.delete(button.dataset.path);
    }

    await refreshData();
    toast("Removed from your space.");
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

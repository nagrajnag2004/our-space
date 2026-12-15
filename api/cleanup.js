module.exports = async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = req.headers.authorization || "";
    if (authHeader !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    return res.status(500).json({
      error: "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable."
    });
  }

  const baseUrl = supabaseUrl.replace(/\/+$/, "");
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    "Content-Type": "application/json"
  };

  const nowIso = new Date().toISOString();

  try {
    // 1. Fetch expired photo records so we can remove their private Storage files first.
    const expiredPhotosRes = await fetch(
      `${baseUrl}/rest/v1/daily_photos?select=id,storage_path&expires_at=lte.${encodeURIComponent(nowIso)}`,
      { headers }
    );
    if (!expiredPhotosRes.ok) {
      throw new Error(`Failed querying expired photos: ${expiredPhotosRes.status} ${await expiredPhotosRes.text()}`);
    }
    const expiredPhotos = await expiredPhotosRes.json();

    let deletedStorageCount = 0;
    let deletedPhotosCount = 0;

    if (expiredPhotos.length > 0) {
      const paths = expiredPhotos.map((p) => p.storage_path).filter(Boolean);
      if (paths.length > 0) {
        const storageRes = await fetch(`${baseUrl}/storage/v1/object/moments`, {
          method: "DELETE",
          headers,
          body: JSON.stringify({ prefixes: paths })
        });
        if (!storageRes.ok) {
          throw new Error(`Failed deleting storage objects: ${storageRes.status} ${await storageRes.text()}`);
        }
        deletedStorageCount = paths.length;
      }

      const ids = expiredPhotos.map((p) => p.id);
      const deletePhotosRes = await fetch(
        `${baseUrl}/rest/v1/daily_photos?id=in.(${ids.join(",")})`,
        {
          method: "DELETE",
          headers: { ...headers, Prefer: "return=representation" }
        }
      );
      if (!deletePhotosRes.ok) {
        throw new Error(`Failed deleting photo rows: ${deletePhotosRes.status} ${await deletePhotosRes.text()}`);
      }
      const deletedRows = await deletePhotosRes.json();
      deletedPhotosCount = Array.isArray(deletedRows) ? deletedRows.length : 0;
    }

    // 2. Delete expired daily thoughts.
    const deletePostsRes = await fetch(
      `${baseUrl}/rest/v1/daily_posts?expires_at=lte.${encodeURIComponent(nowIso)}`,
      {
        method: "DELETE",
        headers: { ...headers, Prefer: "return=representation" }
      }
    );
    if (!deletePostsRes.ok) {
      throw new Error(`Failed deleting expired daily posts: ${deletePostsRes.status} ${await deletePostsRes.text()}`);
    }
    const deletedPosts = await deletePostsRes.json();
    const deletedPostsCount = Array.isArray(deletedPosts) ? deletedPosts.length : 0;

    return res.status(200).json({
      ok: true,
      ranAt: nowIso,
      deletedStorageObjects: deletedStorageCount,
      deletedPhotos: deletedPhotosCount,
      deletedPosts: deletedPostsCount
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}

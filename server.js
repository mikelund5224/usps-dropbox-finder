const express = require("express");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const exifr = require("exifr");

const app = express();
const PORT = process.env.PORT || 3000;

const BOXES_PATH = path.join(__dirname, "data", "boxes.json");
const PHOTOS_DIR = path.join(__dirname, "data", "photos");

// Ensure photos directory exists
fs.mkdirSync(PHOTOS_DIR, { recursive: true });

// Multer setup: disk storage, 10MB limit, image-only filter
const storage = multer.diskStorage({
  destination: PHOTOS_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
    cb(null, "upload-" + Date.now() + ext);
  },
});

const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "photo"));
    }
  },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/photos", express.static(PHOTOS_DIR));

function readBoxes() {
  try {
    if (!fs.existsSync(BOXES_PATH)) {
      fs.mkdirSync(path.dirname(BOXES_PATH), { recursive: true });
      fs.writeFileSync(BOXES_PATH, "[]");
      return [];
    }
    return JSON.parse(fs.readFileSync(BOXES_PATH, "utf-8"));
  } catch {
    return [];
  }
}

function writeBoxes(boxes) {
  fs.mkdirSync(path.dirname(BOXES_PATH), { recursive: true });
  fs.writeFileSync(BOXES_PATH, JSON.stringify(boxes, null, 2));
}

function cleanupFile(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch { /* ignore */ }
}

app.post("/api/collection-boxes", async (req, res) => {
  const { zipCode } = req.body;

  if (!zipCode || !/^\d{5}$/.test(zipCode)) {
    return res.status(400).json({ error: "A valid 5-digit zip code is required." });
  }

  try {
    // Step 1: Geocode the zip code using Nominatim
    const geoRes = await fetch(
      `https://nominatim.openstreetmap.org/search?postalcode=${zipCode}&country=US&format=json&limit=1`,
      { headers: { "User-Agent": "USPSDropboxFinder/1.0" } }
    );
    const geoData = await geoRes.json();

    if (!geoData.length) {
      return res.status(404).json({ error: "Zip code not found." });
    }

    const { lat, lon, display_name } = geoData[0];

    // Step 2: Query Overpass API for USPS collection boxes within 3km
    const overpassQuery = `[out:json];node[amenity=post_box]["operator"~"USPS|United States Postal"](around:3000,${lat},${lon});out body;`;
    const overpassRes = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "USPSDropboxFinder/1.0" },
      body: `data=${encodeURIComponent(overpassQuery)}`,
    });
    const overpassData = await overpassRes.json();

    // Step 3: Transform and sort OSM results by distance
    const centerLat = parseFloat(lat);
    const centerLon = parseFloat(lon);
    const searchRadiusMiles = 3000 / 1609.34; // 3km in miles

    const osmBoxes = (overpassData.elements || [])
      .map((el) => ({
        id: el.id,
        latitude: el.lat,
        longitude: el.lon,
        collectionTimes: el.tags.collection_times || null,
        ref: el.tags.ref || null,
        distance: haversine(centerLat, centerLon, el.lat, el.lon),
        source: "osm",
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 25);

    // Step 4: Load community boxes within the same radius
    const allCommunityBoxes = readBoxes();
    const communityBoxes = allCommunityBoxes
      .map((box) => ({
        ...box,
        distance: haversine(centerLat, centerLon, box.latitude, box.longitude),
        source: "community",
        photoUrl: box.photo ? "/photos/" + box.photo : null,
      }))
      .filter((box) => box.distance <= searchRadiusMiles)
      .sort((a, b) => a.distance - b.distance);

    // Step 5: Merge and sort all results by distance
    const allBoxes = [...osmBoxes, ...communityBoxes]
      .sort((a, b) => a.distance - b.distance);

    res.json({
      center: { lat: centerLat, lon: centerLon, displayName: display_name },
      collectionBoxes: allBoxes,
    });
  } catch (err) {
    console.error("API error:", err.message);
    res.status(502).json({ error: "Failed to fetch data. Please try again." });
  }
});

app.post("/api/add-box", upload.single("photo"), async (req, res) => {
  const uploadedPath = req.file ? req.file.path : null;

  try {
    if (!req.file) {
      return res.status(400).json({ error: "A photo is required." });
    }

    const gpsSource = req.body.gpsSource;
    const notes = req.body.notes || "";
    let latitude, longitude, address, city, state;

    if (gpsSource === "exif") {
      // Verify GPS with server-side exifr
      const gps = await exifr.gps(req.file.path);
      if (!gps || !gps.latitude || !gps.longitude) {
        cleanupFile(uploadedPath);
        return res.status(400).json({ error: "Photo does not contain GPS data. Please enter an address instead." });
      }
      latitude = gps.latitude;
      longitude = gps.longitude;

      // Reverse-geocode for address
      const revRes = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json`,
        { headers: { "User-Agent": "USPSDropboxFinder/1.0" } }
      );
      const revData = await revRes.json();
      const addr = revData.address || {};
      address = [addr.house_number, addr.road].filter(Boolean).join(" ") || revData.display_name || "Unknown";
      city = addr.city || addr.town || addr.village || addr.hamlet || "";
      state = addr.state || "";
    } else if (gpsSource === "address") {
      address = req.body.address;
      city = req.body.city;
      state = req.body.state;

      if (!address || !city || !state) {
        cleanupFile(uploadedPath);
        return res.status(400).json({ error: "Address, city, and state are required." });
      }

      // Forward-geocode via Nominatim
      const query = encodeURIComponent(`${address}, ${city}, ${state}, USA`);
      const geoRes = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${query}&format=json&limit=1`,
        { headers: { "User-Agent": "USPSDropboxFinder/1.0" } }
      );
      const geoData = await geoRes.json();

      if (!geoData.length) {
        cleanupFile(uploadedPath);
        return res.status(404).json({ error: "Could not geocode that address. Please check and try again." });
      }

      latitude = parseFloat(geoData[0].lat);
      longitude = parseFloat(geoData[0].lon);
    } else {
      cleanupFile(uploadedPath);
      return res.status(400).json({ error: "Invalid gpsSource. Must be 'exif' or 'address'." });
    }

    // Build the new box record
    const boxId = "community-" + Date.now();
    const ext = path.extname(req.file.originalname).toLowerCase() || ".jpg";
    const photoFilename = boxId + ext;
    const finalPath = path.join(PHOTOS_DIR, photoFilename);

    // Rename temp upload to final name
    fs.renameSync(req.file.path, finalPath);

    const newBox = {
      id: boxId,
      latitude,
      longitude,
      address,
      city,
      state,
      notes,
      photo: photoFilename,
      gpsSource,
      createdAt: new Date().toISOString(),
    };

    const boxes = readBoxes();
    boxes.push(newBox);
    writeBoxes(boxes);

    res.json({ ...newBox, photoUrl: "/photos/" + photoFilename });
  } catch (err) {
    cleanupFile(uploadedPath);
    console.error("Add box error:", err.message);
    res.status(502).json({ error: "Failed to add dropbox. Please try again." });
  }
});

// Multer error handling middleware
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "File too large. Maximum size is 10MB." });
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({ error: "Invalid file type. Please upload a JPEG, PNG, WebP, or HEIC image." });
    }
    return res.status(400).json({ error: "Upload error: " + err.message });
  }
  next(err);
});

function haversine(lat1, lon1, lat2, lon2) {
  const R = 3958.8; // Earth radius in miles
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

app.listen(PORT, () => {
  console.log(`USPS Dropbox Finder running at http://localhost:${PORT}`);
});

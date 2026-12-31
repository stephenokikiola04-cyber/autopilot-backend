const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.get("/", (req, res) => {
  res.json({
    name: "AutoPilot",
    message: "AutoPilot backend is running.",
    version: "1.0.0",
    status: "online"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    service: "AutoPilot Backend",
    status: "healthy"
  });
});

app.post("/api/inspect", (req, res) => {
  const { url } = req.body || {};

  if (!url || typeof url !== "string") {
    return res.status(400).json({
      success: false,
      message: "Please provide a website URL."
    });
  }

  let parsedUrl;

  try {
    parsedUrl = new URL(url.trim());
  } catch {
    return res.status(400).json({
      success: false,
      message: "Please enter a valid website URL."
    });
  }

  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    return res.status(400).json({
      success: false,
      message: "Only HTTP and HTTPS URLs are supported."
    });
  }

  res.json({
    success: true,
    website: parsedUrl.href,
    hostname: parsedUrl.hostname,
    inspectionStatus: "pending",
    message: "URL received. Inspection engine is coming next."
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found."
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`AutoPilot running on port ${PORT}`);
});

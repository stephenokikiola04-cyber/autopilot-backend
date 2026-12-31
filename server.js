
const express = require("express");
const cors = require("cors");
const cheerio = require("cheerio");
const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({
  origin: process.env.CORS_ORIGIN || "*"
}));

app.use(express.json({ limit: "50kb" }));

// =====================================
// BASIC CONFIGURATION
// =====================================

const MAX_HTML_SIZE = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT = 12000;

// =====================================
// IP ADDRESS SAFETY
// Prevent requests to private networks
// =====================================

function isPublicIP(address) {
  const version = net.isIP(address);

  if (version === 4) {
    const parts = address.split(".").map(Number);
    const [a, b, c] = parts;

    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    ) {
      return false;
    }

    return true;
  }

  if (version === 6) {
    const ip = address.toLowerCase();

    if (
      ip === "::" ||
      ip === "::1" ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff") ||
      ip.startsWith("::ffff:")
    ) {
      return false;
    }

    const firstGroup = parseInt(ip.split(":")[0] || "0", 16);

    // Only accept globally routable unicast space.
    if (firstGroup < 0x2000 || firstGroup >= 0x4000) {
      return false;
    }

    // Documentation-only IPv6 range.
    if (ip.startsWith("2001:db8:")) {
      return false;
    }

    return true;
  }

  return false;
}

// =====================================
// VALIDATE AND RESOLVE WEBSITE URL
// =====================================

async function validatePublicUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("Please provide a valid website URL.");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS URLs are supported.");
  }

  if (url.username || url.password) {
    throw new Error("URLs containing login credentials are not allowed.");
  }

  if (
    (url.protocol === "http:" && url.port && url.port !== "80") ||
    (url.protocol === "https:" && url.port && url.port !== "443")
  ) {
    throw new Error("Only standard website ports are supported.");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("Private and local network addresses are not allowed.");
  }

  let addresses;

  if (net.isIP(hostname)) {
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    try {
      addresses = await dns.lookup(hostname, {
        all: true,
        verbatim: true
      });
    } catch {
      throw new Error("The website hostname could not be resolved.");
    }
  }

  if (
    !addresses.length ||
    addresses.some(item => !isPublicIP(item.address))
  ) {
    throw new Error("This website resolves to an address that cannot be inspected.");
  }

  // Prefer IPv4 when available. Pin the connection to the
  // validated address to reduce DNS rebinding risk.
  const selected =
    addresses.find(item => item.family === 4) || addresses[0];

  return { url, selected };
}

// =====================================
// DOWNLOAD HTML SAFELY
// Redirects are revalidated every time.
// =====================================

async function downloadHtml(url, redirectCount = 0) {
  const { url: safeUrl, selected } =
    await validatePublicUrl(url.toString());

  const transport = safeUrl.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const options = {
      protocol: safeUrl.protocol,
      hostname: safeUrl.hostname.replace(/^\[|\]$/g, ""),
      port: safeUrl.port || (safeUrl.protocol === "https:" ? 443 : 80),
      path: safeUrl.pathname + safeUrl.search,
      method: "GET",
      headers: {
        "User-Agent": "AutoPilot-Website-Inspector/1.0",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Encoding": "identity",
        "Connection": "close"
      },
      lookup: (hostname, lookupOptions, callback) => {
        if (lookupOptions && lookupOptions.all) {
          callback(null, [selected]);
        } else {
          callback(null, selected.address, selected.family);
        }
      }
    };

    if (safeUrl.protocol === "https:") {
      options.servername = safeUrl.hostname.replace(/^\[|\]$/g, "");
    }

    const request = transport.request(options, response => {
      const status = response.statusCode || 0;

      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.destroy();

        if (!location) {
          reject(new Error("The website returned an invalid redirect."));
          return;
        }

        if (redirectCount >= MAX_REDIRECTS) {
          reject(new Error("Too many website redirects."));
          return;
        }

        let nextUrl;

        try {
          nextUrl = new URL(location, safeUrl);
        } catch {
          reject(new Error("The website returned an invalid redirect URL."));
          return;
        }

        downloadHtml(nextUrl, redirectCount + 1)
          .then(resolve)
          .catch(reject);

        return;
      }

      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new Error("Website returned HTTP status " + status + "."));
        return;
      }

      const contentType = String(
        response.headers["content-type"] || ""
      ).toLowerCase();

      if (
        !contentType.includes("text/html") &&
        !contentType.includes("application/xhtml+xml")
      ) {
        response.destroy();
        reject(new Error("The supplied URL did not return an HTML page."));
        return;
      }

      const chunks = [];
      let totalSize = 0;

      response.on("data", chunk => {
        totalSize += chunk.length;

        if (totalSize > MAX_HTML_SIZE) {
          response.destroy();
          reject(new Error("The website page is too large to inspect."));
          return;
        }

        chunks.push(chunk);
      });

      response.on("end", () => {
        resolve({
          html: Buffer.concat(chunks).toString("utf8"),
          finalUrl: safeUrl.href,
          statusCode: status,
          contentType
        });
      });

      response.on("error", reject);
    });

    request.setTimeout(REQUEST_TIMEOUT, () => {
      request.destroy(new Error("Website inspection timed out."));
    });

    request.on("error", reject);
    request.end();
  });
}

// =====================================
// EXTRACT REGISTRATION FORMS
// =====================================

function inspectForms(html, pageUrl) {
  const $ = cheerio.load(html);
  const forms = [];

  $("form").each((formIndex, element) => {
    const form = $(element);

    const actionValue = form.attr("action") || pageUrl;
    let action = actionValue;

    try {
      action = new URL(actionValue, pageUrl).href;
    } catch {
      action = actionValue;
    }

    const fields = [];

    form.find("input, select, textarea, button").each(
      (fieldIndex, fieldElement) => {
        const field = $(fieldElement);
        const tag = fieldElement.tagName.toLowerCase();

        const type =
          (field.attr("type") || (tag === "button" ? "submit" : tag))
            .toLowerCase();

        const id = field.attr("id") || "";
        let label = "";

        if (id) {
          label = $(`label[for="${id.replace(/"/g, '\\"')}"]`)
            .first()
            .text()
            .trim();
        }

        if (!label) {
          label = field.closest("label").text().trim();
        }

        fields.push({
          tag,
          type,
          name: field.attr("name") || "",
          id,
          label: label.slice(0, 150),
          placeholder: field.attr("placeholder") || "",
          required:
            field.is("[required]") ||
            field.attr("aria-required") === "true",
          autocomplete: field.attr("autocomplete") || ""
        });
      }
    );

    forms.push({
      formNumber: formIndex + 1,
      action,
      method: (form.attr("method") || "GET").toUpperCase(),
      fieldCount: fields.length,
      fields
    });
  });

  const title = $("title").first().text().trim();

  return {
    pageTitle: title || "Untitled page",
    formCount: forms.length,
    forms
  };
}

// =====================================
// BASIC API ROUTES
// =====================================

app.get("/", (req, res) => {
  res.json({
    name: "AutoPilot",
    message: "AutoPilot backend is running.",
    version: "2.0.0",
    status: "online"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    service: "AutoPilot Backend",
    status: "healthy",
    version: "2.0.0"
  });
});

// =====================================
// INSPECTION RATE LIMIT
// =====================================

const inspectionRequests = new Map();

function inspectionRateLimit(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxRequests = 10;

  let record = inspectionRequests.get(key);

  if (!record || now - record.startedAt > windowMs) {
    record = {
      startedAt: now,
      count: 0
    };
  }

  record.count += 1;
  inspectionRequests.set(key, record);

  if (record.count > maxRequests) {
    return res.status(429).json({
      success: false,
      message: "Too many inspection requests. Please wait one minute."
    });
  }

  next();
}

// =====================================
// REAL WEBSITE INSPECTION
// =====================================

app.post(
  "/api/inspect",
  inspectionRateLimit,
  async (req, res) => {
    const { url } = req.body || {};

    if (!url || typeof url !== "string") {
      return res.status(400).json({
        success: false,
        message: "Please provide a website URL."
      });
    }

    if (url.length > 2048) {
      return res.status(400).json({
        success: false,
        message: "The website URL is too long."
      });
    }

    try {
      const initialUrl = new URL(url.trim());

      const page = await downloadHtml(initialUrl);
      const results = inspectForms(page.html, page.finalUrl);

      return res.json({
        success: true,
        inspectionStatus: "completed",
        website: page.finalUrl,
        hostname: new URL(page.finalUrl).hostname,
        httpStatus: page.statusCode,
        inspectedAt: new Date().toISOString(),
        ...results,
        message: results.formCount
          ? "Website inspected. Registration and other forms were detected."
          : "Website inspected, but no HTML forms were detected."
      });

    } catch (error) {
      const message = error.message || "Website inspection failed.";

      const clientErrorMessages = [
        "Please provide a valid website URL.",
        "Only HTTP and HTTPS URLs are supported.",
        "URLs containing login credentials are not allowed.",
        "Only standard website ports are supported.",
        "Private and local network addresses are not allowed.",
        "This website resolves to an address that cannot be inspected.",
        "The website hostname could not be resolved."
      ];

      const status = clientErrorMessages.includes(message) ? 400 : 502;

      return res.status(status).json({
        success: false,
        inspectionStatus: "failed",
        message
      });
    }
  }
);

// =====================================
// UNKNOWN API ROUTES
// =====================================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "AutoPilot API route not found."
  });
});

// =====================================
// START SERVER
// =====================================

app.get("/api/test-fixture", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.type("html").send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>AutoPilot Registration Test</title>
    </head>
    <body>
      <h1>Sample Student Registration</h1>

      <form action="/qa-demo-submit" method="POST">

        <label for="fullName">Full Name</label>
        <input
          type="text"
          id="fullName"
          name="fullName"
          placeholder="Enter full name"
          required
        >

        <label for="email">Email Address</label>
        <input
          type="email"
          id="email"
          name="email"
          autocomplete="email"
          required
        >

        <label for="password">Password</label>
        <input
          type="password"
          id="password"
          name="password"
          required
        >

        <label for="country">Country</label>
        <select id="country" name="country">
          <option value="Nigeria">Nigeria</option>
          <option value="Ghana">Ghana</option>
        </select>

        <label>
          <input type="checkbox" name="terms" required>
          I accept the terms
        </label>

        <button type="submit">Register</button>

      </form>
    </body>
    </html>
  `);
});
app.listen(PORT, "0.0.0.0", () => {
  console.log(`AutoPilot v2.0 running on port ${PORT}`);
});


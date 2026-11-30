import type { MetadataRoute } from "next";

/** The installable app ("the application"): served at /manifest.webmanifest. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/app",
    name: "Seseo — your AI sales team",
    short_name: "Seseo",
    description: "Every customer chat in one inbox, answered in real time. Hand-overs, approvals and your money brief on your phone.",
    start_url: "/app?source=pwa",
    scope: "/",
    display: "standalone",
    display_override: ["window-controls-overlay", "standalone"],
    orientation: "portrait",
    background_color: "#f6f8fc",
    theme_color: "#155eef",
    categories: ["business", "productivity"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: "/icons/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
    shortcuts: [
      { name: "Needs you", short_name: "Needs you", url: "/app?f=needs_human", icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }] },
      { name: "To approve", short_name: "Approve", url: "/app?f=approve", icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }] },
      { name: "Money brief", short_name: "Brief", url: "/app/brief", icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }] },
    ],
  };
}

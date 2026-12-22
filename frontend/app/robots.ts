import type { MetadataRoute } from "next";

// The application and marketing pages are private by default: keep every
// authenticated surface out of search indexes.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      disallow: "/",
    },
  };
}

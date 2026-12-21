import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PhoneApp } from "./PhoneApp";
import { withBase } from "../fleet/base";

// The phone page, its own entry (phone/index.html), so the dashboard's views and d3 never load here.
const host = document.getElementById("root");
if (!host) throw new Error("The page has no #root element.");

// The service worker (public/sw.js) that shows pushed notices; browsers offer one only in a secure context.
if ("serviceWorker" in navigator) void navigator.serviceWorker.register(withBase("/sw.js"));

createRoot(host).render(
  <StrictMode>
    <PhoneApp />
  </StrictMode>,
);

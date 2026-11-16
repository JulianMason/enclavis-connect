import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./ui/App";
import { restoreAppearance } from "./ui/theme";
import "./styles/index.css";

restoreAppearance();
const host = document.getElementById("root");
if (!host) throw new Error("index.html is missing its root element");

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

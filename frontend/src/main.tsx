import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { SessionProvider } from "./session";
import "@fontsource-variable/inter";
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "@fontsource/space-grotesk/700.css";
import "./styles.css";
import { startTableLabels } from "./tableLabels";
import "./theme.css";
import "./shell.css";
import { startHaptics } from "./haptics";
import { catchInstallPrompt, InstallPrompt } from "./components/InstallApp";
import UpdateBar from "./components/UpdateBar";

catchInstallPrompt();
startHaptics();

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js"));
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <SessionProvider>
        <App />
        <InstallPrompt />
        <UpdateBar />
      </SessionProvider>
    </BrowserRouter>
  </StrictMode>
);

startTableLabels();

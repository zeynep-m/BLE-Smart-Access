import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { dashboardTitle } from "./config";

function App() {
  return (
    <main>
      <h1>{dashboardTitle}</h1>
      <p>Admin dashboard foundation is ready.</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

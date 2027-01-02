import "./mirra.css";
import "./bosun.css";
import { NuqsAdapter } from "nuqs/adapters/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { DataTableProvider } from "@/data-table";
import { Toaster } from "@/ui/sonner";
import { Home } from "./home";
import { MachineSignIn } from "./machine";
import { SignIn } from "./sign-in";

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", dark.matches);
applyTheme();
dark.addEventListener("change", applyTheme);

const page = JSON.parse(document.getElementById("page")!.textContent!) as AdminPage;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <NuqsAdapter>
      <DataTableProvider locale="zh">
        {page.page === "sign-in" ? <SignIn {...page} /> : page.page === "machine" ? <MachineSignIn {...page} /> : <Home {...page} />}
        <Toaster position="top-center" />
      </DataTableProvider>
    </NuqsAdapter>
  </StrictMode>,
);

import { redirect } from "next/navigation";
import { AuthShell } from "@/components/AuthShell";
import { ActionForm, Submit } from "@/components/forms";
import { INDUSTRY_PACKS } from "@/lib/agent/playbook";
import { addBusiness } from "@/lib/actions/auth";
import { currentWorkspace } from "@/lib/auth";

export default async function Onboarding() {
  const ws = await currentWorkspace();
  if (!ws) redirect("/login");
  if (ws.business) redirect("/app");
  return (
    <AuthShell title="Add your business" subtitle="You'll be able to add more businesses later.">
      <ActionForm action={addBusiness}>
        <div>
          <label className="label" htmlFor="name">Business name</label>
          <input className="input" id="name" name="name" required />
        </div>
        <div>
          <label className="label" htmlFor="industry">Industry</label>
          <select className="input" id="industry" name="industry">
            {Object.entries(INDUSTRY_PACKS).map(([k, v]) => (
              <option key={k} value={k}>{v.label}</option>
            ))}
          </select>
        </div>
        <Submit>Continue</Submit>
      </ActionForm>
    </AuthShell>
  );
}

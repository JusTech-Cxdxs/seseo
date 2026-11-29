import { describe, expect, it } from "vitest";
import { allowedFact, extractFacts, parseBirthday } from "@/lib/agent/memory";
import { detectLanguage } from "@/lib/agent/language";

describe("customer memory", () => {
  it("reads birthdays the way Nigerians write them", () => {
    expect(parseBirthday("my birthday is 14th March")).toBe("1900-03-14");
    expect(parseBirthday("I was born on 05/06/1990")).toBe("1990-06-05");
    expect(parseBirthday("birthday na June 5")).toBe("1900-06-05");
    expect(parseBirthday("I want 14 trucks")).toBeNull();
  });
  it("picks up name, email, city, budget, colour, quantity and timing", () => {
    const { facts, profile } = extractFacts("My name is Ngozi Eze, I'm in Abuja. Budget is ₦30m, I prefer white. We need 3 trucks after payday. ngozi@example.com");
    expect(profile).toMatchObject({ name: "Ngozi Eze", city: "Abuja", email: "ngozi@example.com" });
    const labels = Object.fromEntries(facts.map((f) => [f.label, f.value]));
    expect(labels).toMatchObject({ Budget: "₦30m", "Colour preference": "white", "Quantity interested": "3" });
    expect(labels["Buying timing"]).toMatch(/payday/);
  });
  it("refuses sensitive personal data (NDPA)", () => {
    expect(allowedFact({ label: "Religion", value: "Christian" })).toBe(false);
    expect(allowedFact({ label: "Health", value: "diabetic" })).toBe(false);
    expect(allowedFact({ label: "BVN", value: "22222222222" })).toBe(false);
    expect(allowedFact({ label: "Preferred colour", value: "red" })).toBe(true);
  });
});

describe("language", () => {
  it("recognises Pidgin, Yoruba, Hausa, Igbo", () => {
    expect(detectLanguage("Abeg how much be this one, I wan buy")).toBe("pcm");
    expect(detectLanguage("Ẹ kaaro, elo ni?")).toBe("yo");
    expect(detectLanguage("Sannu, nawa ne?")).toBe("ha");
    expect(detectLanguage("Kedu, ego ole?")).toBe("ig");
    expect(detectLanguage("How much is the truck?")).toBe("en");
  });
});

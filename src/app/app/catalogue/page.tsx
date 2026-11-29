import { and, asc, desc, eq, ilike, or } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, Money, PageHeader } from "@/components/ui";
import { importProducts, saveProduct, setProductActive } from "@/lib/actions/workspace";
import { requireWorkspace } from "@/lib/auth";

export const metadata = { title: "Catalogue" };
export const dynamic = "force-dynamic";

type Product = typeof schema.products.$inferSelect;

const naira = (v: number | null) => (v === null ? "" : String(v / 100));

function ProductFields({ p, bookingKinds }: { p?: Product; bookingKinds: Array<{ key: string; name: string }> }) {
  const k = p?.id ?? "new";
  return (
    <>
      {p ? <input type="hidden" name="id" value={p.id} /> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="label" htmlFor={`name-${k}`}>Name</label>
          <input id={`name-${k}`} name="name" className="input" defaultValue={p?.name ?? ""} required maxLength={200} />
        </div>
        <div>
          <label className="label" htmlFor={`price-${k}`}>Price (₦)</label>
          <input id={`price-${k}`} name="price" inputMode="decimal" className="input" defaultValue={naira(p?.price ?? null)} placeholder="25000 or 25m" required />
        </div>
        <div>
          <label className="label" htmlFor={`floor-${k}`}>Lowest price the agent may agree (₦)</label>
          <input id={`floor-${k}`} name="floorPrice" inputMode="decimal" className="input" defaultValue={naira(p?.floorPrice ?? null)} placeholder="Empty = no discount" />
        </div>
        <div>
          <label className="label" htmlFor={`sku-${k}`}>SKU / code</label>
          <input id={`sku-${k}`} name="sku" className="input" defaultValue={p?.sku ?? ""} />
        </div>
        <div>
          <label className="label" htmlFor={`cat-${k}`}>Category</label>
          <input id={`cat-${k}`} name="category" className="input" defaultValue={p?.category ?? ""} />
        </div>
        <div>
          <label className="label" htmlFor={`stock-${k}`}>Stock</label>
          <input id={`stock-${k}`} name="stock" type="number" min={0} className="input" defaultValue={p?.stock ?? ""} placeholder="Empty = not tracked" />
        </div>
        <div>
          <label className="label" htmlFor={`inst-${k}`}>Instalments (months)</label>
          <input id={`inst-${k}`} name="instalmentMonths" type="number" min={0} max={60} className="input" defaultValue={p?.instalmentMonths ?? ""} placeholder="Empty = pay at once" />
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor={`book-${k}`}>Customers can book</label>
          <select id={`book-${k}`} name="bookingKind" className="input" defaultValue={p?.bookingKind ?? ""}>
            <option value="">Nothing</option>
            {bookingKinds.map((b) => (
              <option key={b.key} value={b.key}>{b.name}</option>
            ))}
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor={`desc-${k}`}>Description</label>
          <textarea id={`desc-${k}`} name="description" rows={3} className="input" defaultValue={p?.description ?? ""} />
        </div>
        <div>
          <label className="label" htmlFor={`attr-${k}`}>Details (one “key: value” per line)</label>
          <textarea
            id={`attr-${k}`}
            name="attributes"
            rows={4}
            className="input font-mono text-xs"
            defaultValue={p ? Object.entries(p.attributes).map(([a, b]) => `${a}: ${b}`).join("\n") : ""}
            placeholder={"colour: white\nengine: 2.0L\nwarranty: 3 years"}
          />
        </div>
        <div>
          <label className="label" htmlFor={`img-${k}`}>Picture links (one per line)</label>
          <textarea id={`img-${k}`} name="images" rows={4} className="input font-mono text-xs" defaultValue={p?.images.join("\n") ?? ""} placeholder="https://…/front.jpg" />
        </div>
      </div>
    </>
  );
}

export default async function CataloguePage({ searchParams }: { searchParams: Promise<{ q?: string; show?: string }> }) {
  const ws = await requireWorkspace("catalogue.edit");
  const sp = await searchParams;
  const q = (sp.q ?? "").trim().slice(0, 80);
  const showAll = sp.show === "all";
  const p = schema.products;
  const [products, bookingKinds] = await Promise.all([
    db
      .select()
      .from(p)
      .where(and(eq(p.businessId, ws.business.id), showAll ? undefined : eq(p.active, true), q ? or(ilike(p.name, `%${q}%`), ilike(p.sku, `%${q}%`), ilike(p.category, `%${q}%`)) : undefined))
      .orderBy(desc(p.active), asc(p.category), asc(p.name))
      .limit(500),
    db.select({ key: schema.bookingTypes.key, name: schema.bookingTypes.name }).from(schema.bookingTypes).where(and(eq(schema.bookingTypes.businessId, ws.business.id), eq(schema.bookingTypes.active, true))),
  ]);
  const cur = ws.business.currency;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Catalogue" subtitle="What the agent sells. It only quotes prices and stock from here, and never goes below the lowest price you set." />

      <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
        <section aria-labelledby="list-h">
          <h2 id="list-h" className="sr-only">Products</h2>
          <form className="mb-3 flex flex-wrap gap-2" role="search">
            <label htmlFor="q" className="sr-only">Search products</label>
            <input id="q" name="q" defaultValue={q} className="input min-w-0 flex-1" placeholder="Search by name, code or category" />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="show" value="all" defaultChecked={showAll} /> Show hidden
            </label>
            <button className="btn-ghost">Search</button>
          </form>
          {products.length ? (
            <ul className="space-y-2" data-testid="product-list">
              {products.map((x) => (
                <li key={x.id} className={`card ${x.active ? "" : "opacity-60"}`}>
                  <details>
                    <summary className="flex cursor-pointer flex-wrap items-center gap-3 p-4">
                      {x.images[0] ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={x.images[0]} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover" />
                      ) : (
                        <span aria-hidden className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-panel-2 text-lg">🏷️</span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block font-semibold">{x.name}</span>
                        <span className="block text-xs text-ink-3">
                          {[x.sku, x.category, x.stock === null ? "stock not tracked" : `${x.stock} in stock`, x.instalmentMonths ? `${x.instalmentMonths} months instalments` : null, x.active ? null : "hidden"].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="block font-bold"><Money v={x.price} currency={cur} /></span>
                        {x.floorPrice !== null ? <span className="block text-xs text-ink-3">lowest <Money v={x.floorPrice} currency={cur} /></span> : null}
                      </span>
                    </summary>
                    <div className="space-y-3 border-t border-line p-4">
                      <ActionForm action={saveProduct} className="space-y-3">
                        <ProductFields p={x} bookingKinds={bookingKinds} />
                        <Submit>Save</Submit>
                      </ActionForm>
                      <form action={setProductActive}>
                        <input type="hidden" name="id" value={x.id} />
                        <input type="hidden" name="active" value={x.active ? "0" : "1"} />
                        <button className={x.active ? "btn-ghost" : "btn-primary"}>{x.active ? "Hide from the agent" : "Show to the agent again"}</button>
                      </form>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          ) : (
            <Empty title={q ? "Nothing matches" : "No products yet"}>
              {q ? <Link href="/app/catalogue" className="text-brand">Clear the search</Link> : "Add your first product, or paste a list from a spreadsheet."}
            </Empty>
          )}
        </section>

        <aside className="space-y-6">
          <section className="card p-5" aria-labelledby="add-h">
            <h2 id="add-h" className="text-lg font-bold">Add a product</h2>
            <ActionForm action={saveProduct} className="mt-3 space-y-3" resetOnOk>
              <div data-testid="product-form" className="space-y-3">
                <ProductFields bookingKinds={bookingKinds} />
              </div>
              <Submit>Add product</Submit>
            </ActionForm>
          </section>

          <section className="card p-5" aria-labelledby="csv-h">
            <h2 id="csv-h" className="text-lg font-bold">Import from a spreadsheet</h2>
            <p className="mt-1 text-sm text-ink-2">
              Paste lines as <code className="text-xs">sku,name,category,price,stock,description</code>. Prices in naira. A known SKU is updated, a new one is added.
            </p>
            <ActionForm action={importProducts} className="mt-3 space-y-3" resetOnOk>
              <label className="sr-only" htmlFor="csv">CSV lines</label>
              <textarea id="csv" name="csv" rows={6} className="input font-mono text-xs" placeholder={"sku,name,category,price,stock,description\nGAC-GS3,GAC GS3 Emzoom,SUV,32000000,4,1.5T turbo compact SUV"} data-testid="csv-import" />
              <Submit className="btn-ghost w-full">Import</Submit>
            </ActionForm>
          </section>
        </aside>
      </div>
    </div>
  );
}

import { DateTime } from "luxon";
import type { Memory } from "../../../domains/memory/schema.ts";
import type { Page } from "../../../utils/page.ts";
import { Pager } from "../pager.tsx";

export const MemoriesList = ({ memories }: { memories: Page<Memory> }) => (
  <>
    <table class="data-table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Memory</th>
          <th>Source</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {memories.items.map((m) => (
          <tr>
            <td>{m.date && DateTime.fromJSDate(m.date, { zone: "utc" }).toFormat("yyyy-MM-dd")}</td>
            <td class="data-text">{m.text}</td>
            <td>{m.source}</td>
            <td>
              {m.externalId === null && (
                <button
                  type="button"
                  hx-delete={`/dashboard/memories/${m.id}`}
                  hx-confirm="Delete this memory?"
                  hx-target="closest tr"
                  hx-swap="delete"
                >
                  Delete
                </button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    <Pager page={memories.page} hasOlder={memories.hasOlder} />
  </>
);

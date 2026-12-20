import type { Page } from "../../utils/page.ts";

export const Pager = ({ page, totalPages }: Pick<Page<unknown>, "page" | "totalPages">) => (
  <form class="pager">
    <button name="page" value={page - 1} disabled={page <= 1}>
      Previous
    </button>
    <span>
      Page {page} of {totalPages}
    </span>
    <button name="page" value={page + 1} disabled={page >= totalPages}>
      Next
    </button>
  </form>
);

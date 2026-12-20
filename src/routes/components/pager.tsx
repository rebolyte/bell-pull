import type { Page } from "../../utils/page.ts";

export const Pager = ({ page, hasOlder }: Pick<Page<unknown>, "page" | "hasOlder">) => (
  <nav class="pager">
    {page > 1 && <a href={`?page=${page - 1}`}>Newer</a>}
    {hasOlder && <a href={`?page=${page + 1}`}>Older</a>}
  </nav>
);

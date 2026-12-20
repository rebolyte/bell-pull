import * as z from "zod";

const PAGE_SIZE = 50;

const pageNumber = z.coerce.number().int().positive().catch(1);

export const parsePage = (raw: string | undefined): number => pageNumber.parse(raw);

export const pageWindow = (page: number) => ({
  limit: PAGE_SIZE + 1,
  offset: (page - 1) * PAGE_SIZE,
});

export const toPage = <T>(rows: T[], page: number) => ({
  items: rows.slice(0, PAGE_SIZE),
  page,
  hasOlder: rows.length > PAGE_SIZE,
});

export type Page<T> = ReturnType<typeof toPage<T>>;

import * as z from "zod";

const PAGE_SIZE = 50;

const pageNumber = z.coerce.number().int().positive().catch(1);

export const parsePage = (raw: string | undefined): number => pageNumber.parse(raw);

export const pageWindow = (page: number) => ({
  limit: PAGE_SIZE,
  offset: (page - 1) * PAGE_SIZE,
});

export const toPage = <T>(items: T[], total: number, page: number) => ({
  items,
  page,
  totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
});

export type Page<T> = ReturnType<typeof toPage<T>>;

import { expect, it } from "vitest";
import { isImplementationRequest } from "./taskLedger";

it.each([
  "In the database connection shop-write set the status of order 4 to paid and update the date.",
  "Remove the duplicates from the database",
  "Create a chart from data/visits.csv and write a short report",
  "Convert data/visits.csv to JSON",
])("no change of the project: %s", (text) =>
  expect(isImplementationRequest(text)).toBe(false),
);
it.each([
  "Add a column to the users table in the database with a migration",
  "Fix the importer that reads data/visits.csv",
  "Write a test for the service that saves orders to the database",
  "Create src/chart.ts that draws the data of visits.csv",
  "Add a report page to the app",
  "Fix the total of an order",
])("a change of the project: %s", (text) =>
  expect(isImplementationRequest(text)).toBe(true),
);

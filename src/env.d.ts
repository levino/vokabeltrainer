/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    user: import('./lib/db').User | null;
    family: import('./lib/db').Family | null;
  }
}

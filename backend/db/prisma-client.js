"use strict";

require("dotenv/config");

const { PrismaPg } = require("@prisma/adapter-pg");
const { PrismaClient } = require("../../generated/prisma/client.ts");

let sharedClient;

function createPrismaClient(options = {}) {
  const connectionString = options.connectionString || process.env.DATABASE_URL;
  if (!options.adapter && !connectionString) {
    throw new Error("DATABASE_URL is required to connect to PostgreSQL.");
  }

  const adapter = options.adapter || new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

function getPrismaClient() {
  if (!sharedClient) sharedClient = createPrismaClient();
  return sharedClient;
}

async function disconnectPrismaClient() {
  if (!sharedClient) return;
  const client = sharedClient;
  sharedClient = undefined;
  await client.$disconnect();
}

module.exports = { createPrismaClient, getPrismaClient, disconnectPrismaClient };

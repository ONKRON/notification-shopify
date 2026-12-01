const request = require("supertest");
const axios = require("axios");
const { Op } = require("sequelize");

const mockFindOne = jest.fn();
const mockFindAll = jest.fn();
const mockSubscriptionInstances = [];
const mockGmailSend = jest.fn();
const mockOAuthClient = {
  setCredentials: jest.fn(),
  getAccessToken: jest.fn().mockResolvedValue({ token: "gmail-token" }),
};
const mockDeliverManagerNotification = jest.fn();

jest.mock("./config/database", () => ({
  authenticate: jest.fn().mockResolvedValue(undefined),
  query: jest.fn(),
}));

jest.mock("./models/Subscription", () =>
  class MockSubscription {
    static findOne(...args) {
      return mockFindOne(...args);
    }

    static findAll(...args) {
      return mockFindAll(...args);
    }

    constructor(values) {
      Object.assign(this, values, { id: 123 });
      this.save = jest.fn().mockResolvedValue(this);
      this.update = jest.fn().mockResolvedValue(this);
      mockSubscriptionInstances.push(this);
    }
  },
);

jest.mock("./models/CronRun", () =>
  class MockCronRun {
    static findAll() {
      return Promise.resolve([]);
    }

    static create() {
      return Promise.resolve({});
    }
  },
);

jest.mock("./models/DigestRun", () =>
  class MockDigestRun {
    static findOne() {
      return Promise.resolve(null);
    }

    static create() {
      return Promise.resolve({});
    }
  },
);

jest.mock("googleapis", () => ({
  google: {
    auth: {
      OAuth2: jest.fn(function OAuth2() {
        return mockOAuthClient;
      }),
    },
    gmail: jest.fn(() => ({
      users: { messages: { send: mockGmailSend } },
    })),
  },
}));

jest.mock("./services/bitrix", () => ({
  deliverProductSubscriptionNotification: (...args) =>
    mockDeliverManagerNotification(...args),
}));

const { app } = require("./index");

const MANAGER_AUTH_HEADER = `Basic ${Buffer.from("manager:hunter2").toString("base64")}`;

beforeEach(() => {
  mockFindOne.mockReset().mockResolvedValue(null);
  mockFindAll.mockReset().mockResolvedValue([]);
  mockGmailSend.mockReset().mockResolvedValue({ data: { id: "gmail-id" } });
  mockDeliverManagerNotification.mockReset().mockResolvedValue(456);
  mockSubscriptionInstances.length = 0;
  process.env.SHOPIFY_DE_STORE = "de-store.myshopify.com";
  process.env.SHOPIFY_TR_STORE = "tr-store.myshopify.com";
  process.env.MANAGER_AUTH_USER = "manager";
  process.env.MANAGER_AUTH_PASSWORD = "hunter2";
});

describe("GET /api/datasheet/gallery", () => {
  const serviceKey = "test-datasheet-key";
  const requestGallery = (sku) => request(app).get("/api/datasheet/gallery").query({ shop: "uk", sku });
  const authorize = (req) => req.set("X-Datasheet-Service-Key", serviceKey);
  const page = (nodes, endCursor = null) => ({
    nodes,
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
  });
  const variant = (sku, id = "gid://shopify/Product/1") => ({ sku, product: { id } });
  const image = (name) => ({ image: { url: `https://cdn.shopify.com/${name}` } });
  const graphql = (data) => ({ status: 200, data: { data } });
  let post;
  let previousEnv;

  beforeEach(() => {
    previousEnv = process.env;
    process.env = {
      ...process.env,
      DATASHEET_SERVICE_KEY: serviceKey,
      SHOPIFY_STORE: "uk-test.myshopify.com",
      SHOPIFY_ACCESS_TOKEN: "test-shopify-token",
      SHOPIFY_API_VERSION: "2025-10",
    };
    post = jest.spyOn(axios, "post").mockRejectedValue(new Error("Unexpected Shopify request"));
  });

  afterEach(() => {
    post.mockRestore();
    process.env = previousEnv;
  });

  test("requires a configured service key and checks it before querying Shopify", async () => {
    expect((await requestGallery("TS2080-B")).status).toBe(401);
    expect((await requestGallery("TS2080-B").set("X-Datasheet-Service-Key", "wrong")).status).toBe(401);
    expect((await authorize(requestGallery(["TS2080-B", "other"]))).status).toBe(400);

    delete process.env.DATASHEET_SERVICE_KEY;
    expect((await authorize(requestGallery("TS2080-B"))).status).toBe(503);
    expect(post).not.toHaveBeenCalled();
  });

  test("finds the exact SKU and returns ordered photo URLs across Shopify pages", async () => {
    const sku = "TS2080-B";
    post
      .mockResolvedValueOnce(graphql({ productVariants: page([variant("TS2080-B-OTHER")], "variants-next") }))
      .mockResolvedValueOnce(graphql({ productVariants: page([variant(sku), variant(sku)]) }))
      .mockResolvedValueOnce(graphql({ product: { media: page([{}, image("first.png")], "media-next") } }))
      .mockResolvedValueOnce(graphql({ product: { media: page([image("last.jpg"), {}, { image: null }]) } }));

    const response = await authorize(requestGallery(sku));
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({
      shop: "uk",
      sku,
      imagesCount: 2,
      firstImageUrl: "https://cdn.shopify.com/first.png",
      lastImageUrl: "https://cdn.shopify.com/last.jpg",
    });
    expect(post.mock.calls.map(([, { variables }]) => variables.after)).toEqual([
      null, "variants-next", null, "media-next",
    ]);
    expect(post.mock.calls[0][1].variables.query).toBe('sku:"TS2080-B"');
    expect(post.mock.calls[2][1].query).toContain("sortKey: POSITION");
    expect(post.mock.calls[2][1].query).toContain("... on MediaImage");

    expect((await requestGallery(sku)).status).toBe(401);
    expect((await authorize(requestGallery(sku))).body).toEqual(response.body);
    expect(post).toHaveBeenCalledTimes(4);
  });

  test("returns 404 for non-exact results and 409 when multiple products share a SKU", async () => {
    post
      .mockResolvedValueOnce(graphql({ productVariants: page([variant("SKU-MISSING-extra")]) }))
      .mockResolvedValueOnce(graphql({ productVariants: page([variant("SKU-DUPLICATE")], "next") }))
      .mockResolvedValueOnce(graphql({
        productVariants: page([variant("SKU-DUPLICATE", "gid://shopify/Product/2")]),
      }));

    expect((await authorize(requestGallery("SKU-MISSING"))).status).toBe(404);
    expect((await authorize(requestGallery("SKU-DUPLICATE"))).status).toBe(409);
    expect(post).toHaveBeenCalledTimes(3);
  });

  test("retries GraphQL throttling and forwards a longer HTTP Retry-After", async () => {
    post
      .mockResolvedValueOnce({ status: 200, data: { errors: [{ extensions: { code: "THROTTLED" } }] } })
      .mockResolvedValueOnce(graphql({ productVariants: page([variant("SKU-THROTTLED")]) }))
      .mockRejectedValueOnce({ response: { status: 429, headers: { "retry-after": "9" } } });

    const response = await authorize(requestGallery("SKU-THROTTLED"));
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("9");
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
  });
});

test("creates a DE subscription without a nickname and sends both notifications", async () => {
  const response = await request(app).post("/send-notification").send({
    email: "customer@example.com",
    sku: "TS2811-B",
    inventory_id: "123456",
    country: "DE",
  });

  expect(response.status).toBe(200);
  expect(mockFindOne).toHaveBeenCalledWith({
    where: {
      email: "customer@example.com",
      sku: "TS2811-B",
      country: "DE",
      notification_sent: false,
    },
  });
  expect(mockSubscriptionInstances[0]).toEqual(
    expect.objectContaining({
      nickname: "Kunde",
      manager_notification_status: "pending",
    }),
  );
  expect(mockDeliverManagerNotification).toHaveBeenCalledWith(
    mockSubscriptionInstances[0],
    "de-store.myshopify.com",
  );
  expect(mockGmailSend).toHaveBeenCalledTimes(1);
});

test("creates a TR subscription and sends both notifications", async () => {
  const response = await request(app).post("/send-notification").send({
    email: "musteri@example.com",
    sku: "TS1881",
    nickname: "Ahmet",
    inventory_id: "987654",
    country: "tr",
  });

  expect(response.status).toBe(200);
  expect(mockFindOne).toHaveBeenCalledWith({
    where: {
      email: "musteri@example.com",
      sku: "TS1881",
      country: "TR",
      notification_sent: false,
    },
  });
  expect(mockSubscriptionInstances[0]).toEqual(
    expect.objectContaining({
      country: "TR",
      nickname: "Ahmet",
      manager_notification_status: "pending",
    }),
  );
  expect(mockDeliverManagerNotification).toHaveBeenCalledWith(
    mockSubscriptionInstances[0],
    "tr-store.myshopify.com",
  );
  expect(mockGmailSend).toHaveBeenCalledTimes(1);
  const rawEmail = mockGmailSend.mock.calls[0][0].requestBody.raw;
  const message = Buffer.from(rawEmail, "base64url").toString("utf8");
  expect(message).toContain(
    `Subject: =?UTF-8?B?${Buffer.from("Ürün stok bildirimi").toString("base64")}?=\r\n`,
  );
});

test("rejects an unsupported country before writing to the database", async () => {
  const response = await request(app).post("/send-notification").send({
    email: "customer@example.com",
    sku: "TS2811-B",
    nickname: "Customer",
    inventory_id: "123456",
    country: "CA",
  });

  expect(response.status).toBe(400);
  expect(mockFindOne).not.toHaveBeenCalled();
});

test("serves the subscriptions dashboard without credentials", async () => {
  const page = await request(app).get("/manager/subscriptions");
  const api = await request(app).get("/api/manager/subscriptions");
  const analytics = await request(app).get("/manager/analytics");

  expect(page.status).toBe(200);
  expect(api.status).toBe(200);
  expect(analytics.status).toBe(200);
});

test("protects only the subscription history module", async () => {
  const historyPage = await request(app).get("/manager/history");
  const historyApi = await request(app).get("/manager/history/data");
  const historyCsv = await request(app).get("/manager/history/export.csv");

  expect(historyPage.status).toBe(401);
  expect(historyPage.headers["www-authenticate"]).toContain("Basic");
  expect(historyApi.status).toBe(401);
  expect(historyCsv.status).toBe(401);
});

test("rejects a wrong password for the subscription history", async () => {
  const wrongHeader = `Basic ${Buffer.from("manager:wrong").toString("base64")}`;
  const response = await request(app)
    .get("/manager/history")
    .set("Authorization", wrongHeader);

  expect(response.status).toBe(401);
});

test("serves the subscription history with valid credentials", async () => {
  const response = await request(app)
    .get("/manager/history")
    .set("Authorization", MANAGER_AUTH_HEADER);

  expect(response.status).toBe(200);
  expect(response.text).toContain("История подписок");
  expect(response.text).toContain(
    "https://cdn.shopify.com/s/files/1/2223/8189/files/favicon_landing.png",
  );
});

test("serves the Vue manager assets without credentials", async () => {
  const appAsset = await request(app).get("/manager/assets/app.js");
  const vueAsset = await request(app).get("/manager/vue.js");
  const logoAsset = await request(app).get("/manager/assets/onkron-logo.svg");

  expect(appAsset.status).toBe(200);
  expect(appAsset.text).toContain("createApp");
  expect(vueAsset.status).toBe(200);
  expect(vueAsset.text).toContain("Vue");
  expect(logoAsset.status).toBe(200);
  expect(logoAsset.headers["content-type"]).toContain("image/svg+xml");
});

test("returns aggregated manager dashboard data without credentials", async () => {
  const response = await request(app).get("/api/manager/subscriptions");

  expect(response.status).toBe(200);
  expect(response.body).toEqual(
    expect.objectContaining({ countries: [], products: [], totalSubscriptions: 0 }),
  );
});

test("returns subscriber details for a SKU without credentials", async () => {
  const response = await request(app).get(
    "/api/manager/subscription-details?sku=TS2811-B&country=DE",
  );

  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    sku: "TS2811-B",
    totalSubscriptions: 0,
    sites: [],
  });
});

test("accepts several countries for subscriber details", async () => {
  const response = await request(app).get(
    "/api/manager/subscription-details?sku=TS2811-B&countries=ES,IT",
  );

  expect(response.status).toBe(200);
  const where = mockFindAll.mock.calls[0][0].where;
  expect(where.country[Op.in]).toEqual(["ES", "IT"]);
});

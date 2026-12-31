import toObjectId from "../../utils/db.js";

const GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
// Shelf life in days per component
const SHELF_DAYS = { whole_blood: 35, rbc: 42, platelet: 5, plasma: 365, cryo: 365 };
const TESTS = ["hiv", "hbsag", "hcv", "syphilis", "malaria"];
const DAY = 86400000;

const str = (max, min = 0) => ({ type: "string", minLength: min, maxLength: max });
const obj = (properties, required = []) => ({ type: "object", additionalProperties: false, required, properties });
const screened = Object.fromEntries(TESTS.map((t) => [`screening.${t}`, "negative"]));

const num = { type: ["number", "null"], minimum: 0, maximum: 2000 };
const nums = (keys) => ({
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(keys.map((k) => [k, num])),
});

const healthProperties = {
  cbc: nums([
    "rbc",
    "wbc",
    "platelet",
    "hct",
    "mcv",
    "mch",
    "mchc",
    "neutrophil",
    "lymphocyte",
    "monocyte",
    "eosinophil",
    "basophil",
  ]),
};

// Returns an error message, or null when the bag may be released
const releaseProblem = (bag, { patient, crossMatched }) => {
  const redCells = ["whole_blood", "rbc"].includes(bag.component);
  if (redCells && !crossMatched) return "Cross-match is required before release";

  const to = patient?.bloodGroup;
  if (redCells && !to) return "Patient blood group is required";
  if (!to || !["whole_blood", "rbc", "plasma"].includes(bag.component)) return null;

  const abo = (g) => g.slice(0, -1);
  const antigens = (g) => abo(g).replace("O", "").split("");
  const within = (a, b) => antigens(a).every((x) => antigens(b).includes(x));
  const rhOk = to.endsWith("+") || bag.bloodGroup.endsWith("-");

  const ok =
    bag.component === "plasma"
      ? within(to, bag.bloodGroup)
      : rhOk && (bag.component === "rbc" ? within(bag.bloodGroup, to) : abo(bag.bloodGroup) === abo(to));
  return ok ? null : `${bag.bloodGroup} ${bag.component} is not compatible with a ${to} patient`;
};

const donorSchema = obj(
  {
    name: str(100, 1),
    phone: { type: "string", pattern: "^01[0-9]{9}$" },
    gender: { type: "string", enum: ["male", "female", "other"] },
    age: { type: "integer", minimum: 18, maximum: 65 },
    weight: { type: ["number", "null"], minimum: 45, maximum: 250 },
    hemoglobin: { type: ["number", "null"], minimum: 5, maximum: 25 },
    address: str(200),
  },
  ["name", "phone", "gender", "age"],
);

const bagBody = obj(
  {
    donor: donorSchema,
    bloodGroup: { type: "string", enum: GROUPS },
    component: { type: "string", enum: Object.keys(SHELF_DAYS) },
    volume: { type: "integer", minimum: 50, maximum: 600 },
    screening: obj(
      Object.fromEntries(TESTS.map((t) => [t, { type: "string", enum: ["pending", "negative", "positive"] }])),
      TESTS,
    ),
    note: str(300),
    ...healthProperties,
  },
  ["donor", "bloodGroup", "component", "volume", "screening"],
);

const releaseBody = obj({
  patient: obj({
    name: str(100),
    phone: str(15),
    age: str(20),
    bloodGroup: { type: "string", enum: ["", ...GROUPS] },
    vitals: nums(["systolic", "diastolic", "pulse", "temperature", "respiration", "spo2"]),
  }),
  hospital: obj({ name: str(150), ward: str(50), doctor: str(150) }),
  crossMatched: { type: "boolean" },
  note: str(300),
});

const idParams = obj({ bloodId: { type: "string", pattern: "^[0-9]{6,10}$" } }, ["bloodId"]);

const listQuery = obj({
  limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  cursor: { type: "integer", minimum: 0 },
  status: { type: "string", enum: ["available", "released"] },
  bloodGroup: { type: "string", enum: GROUPS },
  q: str(100),
  deleted: { type: "boolean", default: false },
});

const dhakaDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dhaka",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

async function bloodBankRoutes(fastify) {
  const col = () => fastify.mongo.db.collection("bloodBags");
  const counters = () => fastify.mongo.db.collection("bloodCounters");
  const labId = (req) => toObjectId(req.user.labId);
  const actor = (req) => ({ id: toObjectId(req.user.id), name: req.user.name });

  await Promise.all([
    col().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }), // auto delete after 1 year
    col().createIndex({ labId: 1, bloodId: 1 }, { unique: true }),
    col().createIndex({ labId: 1, "deletion.status": 1, createdAt: -1 }),
    counters().createIndex({ labId: 1, dateKey: 1 }, { unique: true }),
  ]);

  fastify.addHook("onRequest", fastify.authenticate);
  fastify.addHook("onRequest", fastify.authorize("manageBloodBank"));

  // Explains why a guarded update matched nothing
  const reject = async (req, reply) => {
    const bag = await col().findOne({ labId: labId(req), bloodId: req.params.bloodId });
    if (!bag) return reply.code(404).send({ error: "Blood bag not found" });
    if (bag.deletion.status) return reply.code(410).send({ error: "Blood bag is deleted" });
    if (bag.status === "released") return reply.code(409).send({ error: "Blood bag already released" });
    if (bag.bagExpiresAt <= Date.now()) return reply.code(409).send({ error: "Blood bag has expired" });
    return reply.code(409).send({ error: "All screening tests must be negative before release" });
  };

  const live = (req) => ({ labId: labId(req), bloodId: req.params.bloodId, "deletion.status": false });

  fastify.post("/blood/collect", { schema: { body: bagBody } }, async (req, reply) => {
    const createdAt = Date.now();
    const p = Object.fromEntries(dhakaDate.formatToParts(createdAt).map((x) => [x.type, x.value]));
    const counter = await counters().findOneAndUpdate(
      { labId: labId(req), dateKey: `${p.year}${p.month}${p.day}` },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    // year suffix keeps IDs from repeating on the same date next year
    const seq = String((counter.value ?? counter).seq).padStart(2, "0");
    const bloodId = `${p.day}${p.month}${p.year.slice(-2)}${seq}`;

    await col().insertOne({
      ...req.body,
      labId: labId(req),
      bloodId,
      status: "available",
      createdAt,
      bagExpiresAt: createdAt + SHELF_DAYS[req.body.component] * DAY,
      expiresAt: new Date(createdAt + 365 * DAY),
      createdBy: actor(req),
      release: null,
      deletion: { status: false, at: null, by: null },
    });
    return reply.code(201).send({ bloodId });
  });

  fastify.get("/blood/all", { schema: { querystring: listQuery } }, async (req) => {
    const { limit, cursor, status, bloodGroup, q, deleted } = req.query;
    const filter = { labId: labId(req), "deletion.status": deleted };
    if (status) filter.status = status;
    if (bloodGroup) filter.bloodGroup = bloodGroup;
    if (cursor) filter.createdAt = { $lt: cursor };
    if (q?.trim()) {
      const term = q.trim();
      const regex = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      filter.$or = [{ bloodId: term }, { "donor.phone": term }, { "donor.name": regex }];
    }

    const items = await col()
      .find(filter, { projection: { labId: 0 } })
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    return { items, nextCursor: hasMore ? items.at(-1).createdAt : null };
  });

  // Usable stock per group: available, not expired, fully screened
  fastify.get("/blood/stock", async (req) => {
    const rows = await col()
      .aggregate([
        {
          $match: {
            labId: labId(req),
            "deletion.status": false,
            status: "available",
            bagExpiresAt: { $gt: Date.now() },
            ...screened,
          },
        },
        { $group: { _id: "$bloodGroup", count: { $sum: 1 } } },
      ])
      .toArray();
    return { stock: Object.fromEntries(rows.map((r) => [r._id, r.count])) };
  });

  fastify.put("/blood/:bloodId", { schema: { params: idParams, body: bagBody } }, async (req, reply) => {
    const bag = await col().findOne(live(req), { projection: { createdAt: 1 } });
    if (!bag) return reject(req, reply);
    const res = await col().updateOne(
      { ...live(req), status: "available" },
      {
        $set: {
          ...req.body,
          bagExpiresAt: bag.createdAt + SHELF_DAYS[req.body.component] * DAY,
          updated: { at: Date.now(), by: actor(req) },
        },
      },
    );
    return res.matchedCount ? { success: true } : reject(req, reply);
  });

  fastify.patch("/blood/:bloodId/release", { schema: { params: idParams, body: releaseBody } }, async (req, reply) => {
    const bag = await col().findOne(live(req));
    if (!bag) return reject(req, reply);
    const problem = releaseProblem(bag, req.body);
    if (problem) return reply.code(409).send({ error: problem });

    const res = await col().updateOne(
      {
        ...live(req),
        status: "available",
        bloodGroup: bag.bloodGroup,
        component: bag.component,
        bagExpiresAt: { $gt: Date.now() },
        ...screened,
      },
      { $set: { status: "released", release: { ...req.body, at: Date.now(), by: actor(req) } } },
    );
    return res.matchedCount ? { success: true } : reject(req, reply);
  });

  fastify.patch("/blood/:bloodId/delete", { schema: { params: idParams } }, async (req, reply) => {
    const res = await col().updateOne(live(req), {
      $set: { deletion: { status: true, at: Date.now(), by: actor(req) } },
    });
    return res.matchedCount ? { success: true } : reject(req, reply);
  });
}

export default bloodBankRoutes;

import { Firestore, WriteBatch } from "firebase-admin/firestore";

const BATCH_OP_LIMIT = 400;

/**
 * Helper per commit Firestore in blocchi sotto al limite di 500 operazioni per batch.
 */
export class ChunkedBatchWriter {
  private batch: WriteBatch;
  private ops = 0;

  constructor(private readonly db: Firestore) {
    this.batch = db.batch();
  }

  private async flushIfFull() {
    if (this.ops >= BATCH_OP_LIMIT) {
      await this.batch.commit();
      this.batch = this.db.batch();
      this.ops = 0;
    }
  }

  async set(
    ref: FirebaseFirestore.DocumentReference,
    data: FirebaseFirestore.WithFieldValue<FirebaseFirestore.DocumentData>,
    options?: FirebaseFirestore.SetOptions,
  ) {
    if (options) this.batch.set(ref, data, options);
    else this.batch.set(ref, data);
    this.ops++;
    await this.flushIfFull();
  }

  async update(
    ref: FirebaseFirestore.DocumentReference,
    data: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>,
  ) {
    this.batch.update(ref, data);
    this.ops++;
    await this.flushIfFull();
  }

  async delete(ref: FirebaseFirestore.DocumentReference) {
    this.batch.delete(ref);
    this.ops++;
    await this.flushIfFull();
  }

  async commit() {
    if (this.ops > 0) {
      await this.batch.commit();
      this.batch = this.db.batch();
      this.ops = 0;
    }
  }
}

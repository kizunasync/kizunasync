import type { Page } from '@playwright/test'

/** The IndexedDB database that records where each store is placed. */
export const PLACEMENT = 'kizunasync-turso-placement-v1'

export async function placementValues(page: Page): Promise<number[]> {
  return page.evaluate(async (placement) => {
    const opening = indexedDB.open(placement)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onerror = () => reject(opening.error ?? new Error('placement open failed'))
      opening.onsuccess = () => resolve(opening.result)
    })

    try {
      return await new Promise<number[]>((resolve, reject) => {
        const request = db.transaction('databases', 'readonly').objectStore('databases').getAll()

        request.onerror = () => reject(request.error ?? new Error('placement read failed'))
        request.onsuccess = () => {
          const values = request.result

          resolve(Array.isArray(values) ? values.filter((item: unknown): item is number => typeof item === 'number') : [])
        }
      })
    } finally {
      db.close()
    }
  }, PLACEMENT)
}

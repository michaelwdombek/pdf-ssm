import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UserError } from './errors.js'

/** stamp: shared, everyone can use it. signature: only for agents with the right "sign". */
export interface Asset {
  id: string
  kind: 'stamp' | 'signature'
  name: string
  savedBy: string
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function checkPng(bytes: Buffer): Buffer {
  if (bytes.length > 5 * 1024 * 1024) throw new UserError(413, 'Das Bild ist zu groß (höchstens 5 MB).')
  if (!bytes.subarray(0, 8).equals(PNG)) throw new UserError(400, 'Das Bild muss ein PNG sein.')
  return bytes
}

export class Assets {
  private list: Asset[] = []
  private dir: string

  constructor(storageRoot: string) {
    this.dir = join(storageRoot, 'assets')
  }

  private get index() {
    return join(this.dir, 'index.json')
  }

  async setup(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    try {
      this.list = JSON.parse(await readFile(this.index, 'utf-8')) as Asset[]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  private async save(list: Asset[]): Promise<void> {
    await writeFile(`${this.index}.new`, JSON.stringify(list, null, 2), { mode: 0o600 })
    await rename(`${this.index}.new`, this.index)
    this.list = list
  }

  all(): Asset[] {
    return this.list
  }

  find(id: string): Asset {
    const asset = this.list.find(item => item.id === id)
    if (!asset) throw new UserError(404, 'Diesen Stempel gibt es nicht.')
    return asset
  }

  image(id: string): Promise<Buffer> {
    return readFile(join(this.dir, `${this.find(id).id}.png`))
  }

  async add(kind: Asset['kind'], name: string, savedBy: string, png: Buffer): Promise<Asset> {
    const asset: Asset = { id: randomUUID(), kind, name, savedBy }
    await writeFile(join(this.dir, `${asset.id}.png`), checkPng(png), { mode: 0o600 })
    await this.save([...this.list, asset])
    return asset
  }

  async remove(id: string): Promise<void> {
    const asset = this.find(id)
    await this.save(this.list.filter(item => item !== asset))
    await unlink(join(this.dir, `${asset.id}.png`))
  }
}

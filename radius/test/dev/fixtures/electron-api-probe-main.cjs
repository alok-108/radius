// Runs inside the real Electron binary. Given the main-process API the
// typings declare (RADIUS_API_PROBE_SURFACE), writes the members the binary
// does not have to RADIUS_API_PROBE_OUT, then exits without opening a window.
const { readFileSync, writeFileSync } = require('node:fs')
const electron = require('electron')

const { classes, moduleExports, classExports } = JSON.parse(readFileSync(process.env.RADIUS_API_PROBE_SURFACE, 'utf8'))

electron.app.whenReady().then(() => {
  const missing = []
  const checked = new Set()
  const isFunction = (object, name) => {
    try {
      return typeof object[name] === 'function'
    } catch {
      return true // A getter that throws here still exists.
    }
  }
  // An object's declared methods, and those of the objects it holds as properties.
  const methods = (label, object, type, nested = false) => {
    const declared = classes[type]
    if (!declared || checked.has(label)) return
    checked.add(label)
    for (const name of declared.methods) if (!isFunction(object, name)) missing.push(`${label}.${name}()`)
    if (nested) return
    for (const [property, propertyType] of Object.entries(declared.properties)) {
      let value
      try {
        value = object[property]
      } catch {
        continue
      }
      if (value == null) missing.push(`${label}.${property}`)
      else methods(`${label}.${property}`, value, propertyType, true)
    }
  }
  const statics = (label, object, type) => {
    for (const name of classes[type]?.statics ?? []) if (!isFunction(object, name)) missing.push(`${label}.${name}()`)
  }

  for (const [name, type] of Object.entries(moduleExports)) {
    const value = electron[name]
    if (value === undefined) missing.push(name)
    else if (type.startsWith('typeof ')) statics(name, value, type.slice('typeof '.length))
    else methods(name, value, type)
  }
  for (const name of classExports) {
    const value = electron[name]
    if (typeof value !== 'function') {
      missing.push(name)
      continue
    }
    statics(name, value, name)
    for (const method of classes[name]?.methods ?? []) if (!(method in value.prototype)) missing.push(`${name}#${method}()`)
  }
  methods('session.defaultSession', electron.session.defaultSession, 'Session')
  methods('webContents', new electron.WebContentsView().webContents, 'WebContents')

  writeFileSync(process.env.RADIUS_API_PROBE_OUT, JSON.stringify({ version: process.versions.electron, objects: checked.size, missing }))
  electron.app.exit(0)
}).catch((error) => {
  console.error(error)
  electron.app.exit(1)
})

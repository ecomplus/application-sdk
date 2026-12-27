'use strict'

const setupStores = (client, options) => {
  const { collRef, debug } = client
  const { procedures, callback } = options
  // handle saving procedures list to Store API
  const saveProcedures = require('./../methods/save-procedures')(client)
  // handle updating app resource on Store API
  const apiApp = require('./../methods/api-app')(client)

  const task = async () => {
    // get one store waiting for setup process
    const snapshot = await collRef
      .where('setted_up', '==', false)
      .orderBy('created_at', 'asc')
      .limit(1)
      .get()

    if (snapshot.empty) {
      // no store to setup, schedule next check
      setTimeout(task, 1000)
      return
    }

    const doc = snapshot.docs[0]
    const row = doc.data()

    if (!row.access_token) {
      // token not ready yet, wait and retry
      setTimeout(task, 500)
      return
    }

    const storeId = row.store_id

    ;(async function loop () {
      // save procedures
      let error
      try {
        await saveProcedures(storeId, procedures)
      } catch (err) {
        error = err
      }

      // after procedures saved
      // run callback function if any
      if (typeof callback === 'function') {
        await callback(error, { storeId })
      }
      // all async process done
      // schedule next store to setup
      setTimeout(task, 200)

      if (!error) {
        // all done with success
        // remove from queue
        collRef.doc(row.authentication_id).update({ setted_up: true })
          .then(() => {
            if (debug) {
              debug(`✓ Store #${storeId} successfully setted up with procedures created`)
            }
          })
          .catch(err => { throw err })
      } else if (!error.appAuthRemoved) {
        const { response } = error
        const status = response && response.status
        const errorCode = response && response.data && response.data.error_code
        const isAuthError = (status === 401 && errorCode !== 132) || status === 403

        if (isAuthError) {
          // remove from queue to stop retrying after auth/scope error
          collRef.doc(row.authentication_id).update({ setted_up: true })
            .then(() => {
              if (debug) {
                debug(`! Store #${storeId} removed from setup queue after auth error (${status})`)
              }
            })
            .catch(err => {
              if (debug) {
                debug(`! Store #${storeId} failed to remove from setup queue: ${err.message}`)
              }
            })

          const canSaveHiddenData = error.auth &&
            error.auth.row &&
            error.auth.row.application_id &&
            (!error.appErrorLog || error.appErrorLog === true)

          if (canSaveHiddenData) {
            const setupError = {
              url: (response.config && response.config.url) || '/procedures.json',
              method: (response.config && response.config.method) || 'POST',
              response: response.data
            }
            const hiddenData = { setup_error: setupError }
            if (!error.appErrorLogged) {
              hiddenData.last_api_error = setupError
            }
            apiApp(storeId, 'hidden_data', 'PATCH', hiddenData, error.auth)
              .catch(err => {
                if (debug) {
                  debug(`! Store #${storeId} failed to save setup error on app hidden data: ${err.message}`)
                }
              })
          }
        }
      }
    }())
  }

  // start task loop
  task()
  if (debug) {
    debug('Starting `setupStores` service')
  }
}

module.exports = setupStores
